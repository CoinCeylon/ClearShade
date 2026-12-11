import { parseArgs } from "node:util";

import {
  BlueprintError,
  DeploymentMismatchError,
  loadBlueprint,
  loadDeployment,
  parseDeployment,
  verifyDeployment,
  type Blueprint,
  type Deployment,
  type DeploymentDifference,
} from "@clearshade/cardano";

/*
 * The validator freeze check (#26, DESIGN §5.1).
 *
 * A deployed validator must not change: its hash is a policy ID and an address, and a new hash
 * strands everything minted or locked under the old one. Two rules are checked.
 *
 *   1. Every validator recorded in deployments/<network>.json is still what plutus.json gives for
 *      the recorded parameters: script hash, policy ID, address, blueprint hash, parameters and
 *      build settings (`verifyDeployment`, the check every service runs at start-up).
 *   2. Nothing recorded in the deployment file was changed since the base commit. Recording a
 *      validator that was not deployed before is not a change.
 *
 * Until a `validators-v*` tag exists the freeze is not in force, and a breach is a warning. From
 * the first tag on it is a failure. A pull request the whole team agreed on carries the label
 * `validators-change`, and CI skips the job for it.
 *
 * The check reads two files and asks git three questions. It touches no network and no key.
 */

/** The tags that put the freeze in force. */
export const FREEZE_TAGS = "validators-v*";

/** A value recorded at the base commit that is different now. */
export type RecordChange = { field: string; was: string; is: string };

export type FreezeInput = {
  network: Deployment["network"];
  blueprint: Blueprint;
  deployment: Deployment;
  /**
   * The deployment file at the base commit. Null: there was no file then. Undefined: no base was
   * given, and the second rule is not checked.
   */
  base?: Deployment | null;
  /** The `validators-v*` tags of the repository. */
  tags: readonly string[];
};

export type FreezeResult = {
  /** True once a `validators-v*` tag exists. */
  inForce: boolean;
  /** Rule 1: what plutus.json no longer gives. */
  differences: DeploymentDifference[];
  /** Rule 2: what was recorded at the base commit and is different now. */
  changes: RecordChange[];
  /** The recorded validators that were compared with plutus.json. */
  checked: string[];
  /** Validators plutus.json has that are not recorded. */
  notDeployed: string[];
  /** 0: nothing differs, or the freeze is not in force yet. 1: the freeze is broken. */
  exitCode: 0 | 1;
  /** The report, line by line. */
  lines: string[];
};

const show = (value: unknown): string =>
  value === undefined ? "nothing" : typeof value === "string" ? value : JSON.stringify(value);

/** Every leaf of a recorded value, as `path → value`: `registry.seed.txHash`, `deposit.params[0]`. */
function leaves(value: unknown, path: string, into: Map<string, unknown>): Map<string, unknown> {
  if (Array.isArray(value)) value.forEach((item, index) => leaves(item, `${path}[${index}]`, into));
  else if (typeof value === "object" && value !== null)
    for (const [key, item] of Object.entries(value)) leaves(item, path === "" ? key : `${path}.${key}`, into);
  else into.set(path, value);
  return into;
}

/**
 * Rule 2: everything recorded at the base commit that is different, or gone, now. A component
 * that was null at the base and is recorded now is a new deployment, not a change.
 */
export function recordChanges(base: Deployment, current: Deployment): RecordChange[] {
  const changes: RecordChange[] = [];
  const now = leaves(current, "", new Map());
  for (const [field, was] of leaves(base, "", new Map())) {
    // A component that was not deployed at the base is recorded as null there.
    if (was === null) continue;
    const is = now.get(field);
    if (is !== was) changes.push({ field, was: show(was), is: show(is) });
  }
  return changes;
}

/** Applies both rules and writes the report. Reads nothing: everything is given. */
export function checkValidatorFreeze(input: FreezeInput): FreezeResult {
  const { network, blueprint, deployment, base, tags } = input;
  const inForce = tags.length > 0;
  const lines: string[] = [`validator freeze check: deployments/${network}.json against plutus.json`];

  let differences: DeploymentDifference[] = [];
  let checked: string[] = [];
  let notDeployed: string[] = [];
  try {
    const verified = verifyDeployment(blueprint, deployment);
    checked = Object.keys(verified.scripts);
    notDeployed = verified.notDeployed;
  } catch (error) {
    if (!(error instanceof DeploymentMismatchError)) throw error;
    differences = error.differences;
  }
  const changes = base ? recordChanges(base, deployment) : [];

  if (differences.length === 0) {
    lines.push(`  unchanged: ${checked.length > 0 ? checked.join(", ") : "nothing is deployed"}`);
    if (notDeployed.length > 0) lines.push(`  in plutus.json, not deployed yet: ${notDeployed.join(", ")}`);
  }
  for (const { field, recorded, computed } of differences)
    lines.push(`  DIFFERENT  ${field}: recorded ${recorded}, plutus.json gives ${computed}`);

  if (base === undefined)
    lines.push("  no base commit was given: the deployment file is not compared with an earlier one");
  else if (base === null)
    lines.push("  the base commit has no deployment file: nothing recorded there can have changed");
  else if (changes.length === 0) lines.push("  nothing recorded at the base commit was changed");
  for (const { field, was, is } of changes)
    lines.push(`  CHANGED    ${field}: was ${was} at the base commit, is ${is}`);

  lines.push(
    inForce
      ? `  the freeze is in force (${[...tags].sort().join(", ")})`
      : `  no ${FREEZE_TAGS} tag exists: the freeze is not in force yet`,
  );
  const broken = differences.length > 0 || changes.length > 0;
  if (!broken) lines.push("ok: the deployed validators are unchanged");
  else if (inForce)
    lines.push(
      "FAILED: a frozen validator, or its record, was changed. A change the whole team agreed on carries the label validators-change (#26).",
    );
  else lines.push("WARNING: this would fail once the validators are frozen. Until then it is only reported.");
  return { inForce, differences, changes, checked, notDeployed, exitCode: broken && inForce ? 1 : 0, lines };
}

/* ------------------------------------------------------------------------------------------ */
/* The command                                                                                */
/* ------------------------------------------------------------------------------------------ */

/** What the command needs from outside: where to print, and git. */
export type FreezeIo = {
  out: (line: string) => void;
  err: (line: string) => void;
  /** Runs git in the repository and gives its exit status and standard output. */
  git: (args: string[]) => { status: number | null; stdout: string };
};

const USAGE =
  "usage: check-validator-freeze [--network preprod|devnet] [--base <commit>] [--blueprint <plutus.json>] [--deployment <file.json>]";

/** A base that names no commit: none given, or the all-zero hash GitHub sends for a new branch. */
const noCommit = (base: string | undefined): boolean => base === undefined || /^0*$/.test(base.trim());

/**
 * Runs the check and gives the exit status: 0 when nothing differs or the freeze is not in force
 * yet, 1 when the freeze is broken, 2 when the check could not be made (bad options, unreadable
 * files, a shallow clone, a base commit git does not know). A check that could not be made is
 * never reported as a pass.
 */
export function runFreezeCheck(argv: string[], io: FreezeIo): number {
  let options: { network?: string; base?: string; blueprint?: string; deployment?: string };
  try {
    options = parseArgs({
      // pnpm passes a lone "--" through when the script is run as `pnpm check:validator-freeze -- …`.
      args: argv.filter((argument) => argument !== "--"),
      options: {
        network: { type: "string" },
        base: { type: "string" },
        blueprint: { type: "string" },
        deployment: { type: "string" },
      },
      strict: true,
      allowPositionals: false,
    }).values;
  } catch {
    io.err(USAGE);
    return 2;
  }
  const network = options.network ?? "preprod";
  if (network !== "preprod" && network !== "devnet") {
    io.err(`--network must be preprod or devnet (test networks only), not "${network}"`);
    io.err(USAGE);
    return 2;
  }

  // The tags decide between a warning and a failure, so they must all be there.
  const shallow = io.git(["rev-parse", "--is-shallow-repository"]);
  if (shallow.status !== 0) {
    io.err("git could not be asked about this repository, so the freeze tags cannot be read");
    return 2;
  }
  if (shallow.stdout.trim() === "true") {
    io.err(
      "this is a shallow clone: its tags and the base commit may be missing. Fetch the full history (in CI: fetch-depth: 0).",
    );
    return 2;
  }
  const listed = io.git(["tag", "--list", FREEZE_TAGS]);
  if (listed.status !== 0) {
    io.err("git could not list the tags");
    return 2;
  }
  const tags = listed.stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");

  let blueprint: Blueprint;
  let deployment: Deployment;
  try {
    blueprint = loadBlueprint(options.blueprint);
    deployment = loadDeployment(network, options.deployment);
  } catch (error) {
    if (!(error instanceof BlueprintError)) throw error;
    io.err(error.message);
    return 2;
  }

  // The deployment file as it was at the commit this change starts from.
  let base: Deployment | null | undefined;
  if (options.deployment !== undefined && !noCommit(options.base)) {
    io.err("--base compares the repository's own deployment file: it cannot be used with --deployment");
    return 2;
  }
  if (!noCommit(options.base)) {
    const from = io.git(["merge-base", (options.base ?? "").trim(), "HEAD"]);
    const commit = from.stdout.trim();
    if (from.status !== 0 || commit === "") {
      io.err(`git does not know the base commit "${options.base ?? ""}" or how it relates to HEAD`);
      return 2;
    }
    const path = `deployments/${network}.json`;
    const exists = io.git(["cat-file", "-e", `${commit}:${path}`]);
    if (exists.status !== 0) base = null;
    else {
      const shown = io.git(["show", `${commit}:${path}`]);
      try {
        if (shown.status !== 0) throw new Error("git show failed");
        base = parseDeployment(JSON.parse(shown.stdout) as unknown);
      } catch {
        io.err(`${path} at the base commit ${commit} cannot be read as a deployment file`);
        return 2;
      }
    }
  }

  const result = checkValidatorFreeze({
    network,
    blueprint,
    deployment,
    tags,
    ...(base === undefined ? {} : { base }),
  });
  for (const line of result.lines) (result.exitCode === 0 ? io.out : io.err)(line);
  return result.exitCode;
}
