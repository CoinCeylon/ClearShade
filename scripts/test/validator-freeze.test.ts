import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import {
  blueprintHashes,
  DEPOSIT_ASSET_NAME,
  loadBlueprint,
  REGISTRY_ASSET_NAME,
  scriptAddress,
  type Blueprint,
  type Deployment,
  type TitleDeployment,
} from "@clearshade/cardano";
import { afterAll, describe, expect, it } from "vitest";

import { depositScript, emptyDeployment, registryScript, titleScript } from "../src/lib/deploy-plan.js";
import { ROOT } from "../src/lib/env.js";
import {
  checkValidatorFreeze,
  recordChanges,
  runFreezeCheck,
  type FreezeIo,
} from "../src/lib/validator-freeze.js";

/*
 * The validator freeze check (#26). The blueprint is the repository's; a changed validator is a
 * changed copy of it, made in the test, never the file itself. Git is a stand-in that answers
 * what the test tells it to.
 */

const BLUEPRINT_FILE = resolve(ROOT, "contracts/cardano/plutus.json");
const blueprint = loadBlueprint(BLUEPRINT_FILE);
const seed = { txHash: "5e".repeat(32), outputIndex: 0 };
const ref = (byte: string) => ({ txHash: byte.repeat(32), outputIndex: 0 });

/** A deployment file with registry and deposit deployed from this blueprint. */
function deployed(): Deployment {
  const registry = registryScript(blueprint, seed);
  const deposit = depositScript(blueprint, registry.hash);
  return {
    ...emptyDeployment("preprod", blueprint),
    registry: {
      seed,
      scriptHash: registry.hash,
      policyId: registry.hash,
      address: scriptAddress(registry.code, 0),
      assetName: REGISTRY_ASSET_NAME,
      blueprintHash: registry.blueprintHash,
      bootstrapTx: "cd".repeat(32),
      referenceScript: ref("ab"),
    },
    deposit: {
      params: [registry.hash],
      scriptHash: deposit.hash,
      policyId: deposit.hash,
      assetName: DEPOSIT_ASSET_NAME,
      blueprintHash: deposit.blueprintHash,
      referenceScript: ref("ac"),
    },
  };
}

function titleSection(deployment: Deployment): TitleDeployment {
  const registry = deployment.registry?.policyId ?? "";
  const deposit = deployment.deposit?.policyId ?? "";
  const script = titleScript(blueprint, registry, deposit);
  return {
    params: [registry, deposit],
    scriptHash: script.hash,
    policyId: script.hash,
    address: scriptAddress(script.code, 0),
    blueprintHash: script.blueprintHash,
    referenceScript: ref("ad"),
  };
}

const withTitle = (): Deployment => ({ ...deployed(), title: titleSection(deployed()) });

/** A copy of the blueprint in which one validator compiles to other bytes: a changed validator. */
function changedBlueprint(validatorName: string): Blueprint {
  const copy = structuredClone(blueprint);
  const mine = (title: string) => title.startsWith(`${validatorName}.`);
  for (const validator of copy.validators)
    if (mine(validator.title) && validator.compiledCode !== undefined)
      validator.compiledCode = `${validator.compiledCode.slice(0, -2)}${
        validator.compiledCode.endsWith("00") ? "01" : "00"
      }`;
  const computed = blueprintHashes(copy).find(({ name }) => name === validatorName)?.computed;
  for (const validator of copy.validators)
    if (mine(validator.title) && computed !== undefined) validator.hash = computed;
  return copy;
}

const TAG = ["validators-v1"];
const check = (
  deployment: Deployment,
  tags: string[] = TAG,
  base?: Deployment | null,
  bp: Blueprint = blueprint,
) =>
  checkValidatorFreeze({
    network: "preprod",
    blueprint: bp,
    deployment,
    tags,
    ...(base === undefined ? {} : { base }),
  });

describe("the freeze check, rule 1: what is recorded is what plutus.json gives", () => {
  it("passes a deployment that matches, with and without a title", () => {
    const withoutTitle = check(deployed());
    expect(withoutTitle.exitCode).toBe(0);
    expect(withoutTitle.differences).toEqual([]);
    expect(withoutTitle.checked.sort()).toEqual(["alwaysFail", "deposit", "registry"]);
    expect(withoutTitle.notDeployed).toEqual(["title"]);
    expect(withoutTitle.lines.at(-1)).toBe("ok: the deployed validators are unchanged");

    const all = check(withTitle());
    expect(all.exitCode).toBe(0);
    expect(all.checked.sort()).toEqual(["alwaysFail", "deposit", "registry", "title"]);
    expect(all.notDeployed).toEqual([]);
  });

  it("passes a file with nothing deployed but the lock address", () => {
    const result = check(emptyDeployment("preprod", blueprint));
    expect(result.exitCode).toBe(0);
    expect(result.checked).toEqual(["alwaysFail"]);
    expect(result.notDeployed.sort()).toEqual(["deposit", "registry", "title"]);
  });

  it.each([
    ["registry.policyId", (d: Deployment) => void (d.registry && (d.registry.policyId = "1".repeat(56)))],
    ["registry.scriptHash", (d: Deployment) => void (d.registry && (d.registry.scriptHash = "1".repeat(56)))],
    [
      "registry.blueprintHash",
      (d: Deployment) => void (d.registry && (d.registry.blueprintHash = "1".repeat(56))),
    ],
    ["registry.address", (d: Deployment) => void (d.registry && (d.registry.address = d.alwaysFail.address))],
    ["deposit.policyId", (d: Deployment) => void (d.deposit && (d.deposit.policyId = "1".repeat(56)))],
    ["alwaysFail.scriptHash", (d: Deployment) => void (d.alwaysFail.scriptHash = "1".repeat(56))],
    ["alwaysFail.address", (d: Deployment) => void (d.alwaysFail.address = d.registry?.address ?? "")],
    ["title.policyId", (d: Deployment) => void (d.title = { ...titleSection(d), policyId: "1".repeat(56) })],
    [
      "title.scriptHash",
      (d: Deployment) => void (d.title = { ...titleSection(d), scriptHash: "1".repeat(56) }),
    ],
    [
      "title.address",
      (d: Deployment) => void (d.title = { ...titleSection(d), address: d.alwaysFail.address }),
    ],
    [
      "title.blueprintHash",
      (d: Deployment) => void (d.title = { ...titleSection(d), blueprintHash: "1".repeat(56) }),
    ],
  ])("fails on a changed hash: %s", (fieldName, change) => {
    const deployment = withTitle();
    change(deployment);
    const result = check(deployment);
    expect(result.exitCode).toBe(1);
    expect(result.differences.map(({ field }) => field)).toContain(fieldName);
    expect(result.lines.join("\n")).toContain(`DIFFERENT  ${fieldName}: recorded `);
    expect(result.lines.at(-1)).toMatch(/^FAILED: .*validators-change/);
  });

  it.each([
    [
      "the seed of the registry",
      (d: Deployment) => void (d.registry && (d.registry.seed = { ...seed, outputIndex: 1 })),
      "registry.policyId",
    ],
    [
      "the registry policy ID given to deposit",
      (d: Deployment) => void (d.deposit && (d.deposit.params = ["2".repeat(56)])),
      "deposit.params[0] (registry_policy)",
    ],
    [
      "the title's parameters the wrong way round",
      (d: Deployment) => {
        const title = titleSection(d);
        d.title = { ...title, params: [title.params[1], title.params[0]] };
      },
      "title.params[0] (registry_policy)",
    ],
    [
      "another tUSD-D policy ID given to the title",
      (d: Deployment) =>
        void (d.title = { ...titleSection(d), params: [titleSection(d).params[0], "3".repeat(56)] }),
      "title.params[1] (deposit_policy)",
    ],
  ])("fails on a changed parameter: %s", (_what, change, fieldName) => {
    const deployment = withTitle();
    change(deployment);
    const result = check(deployment);
    expect(result.exitCode).toBe(1);
    expect(result.differences.map(({ field }) => field)).toContain(fieldName);
  });

  it.each(["always_fail", "title", "deposit", "registry"])(
    "fails when the %s validator in a copy of the blueprint has changed",
    (validator) => {
      const result = check(withTitle(), TAG, undefined, changedBlueprint(validator));
      expect(result.exitCode).toBe(1);
      const key = validator === "always_fail" ? "alwaysFail" : validator;
      expect(result.differences.some(({ field }) => field.startsWith(`${key}.`))).toBe(true);
      // The real blueprint, untouched by the copy, still passes.
      expect(check(withTitle()).exitCode).toBe(0);
    },
  );

  it("fails on build settings other than the blueprint's", () => {
    expect(check({ ...deployed(), traceLevel: "verbose" }).differences).toEqual([
      { field: "traceLevel", recorded: "verbose", computed: "silent" },
    ]);
    expect(check({ ...deployed(), aiken: "1.1.21" }).exitCode).toBe(1);
  });

  it("only warns while no validators-v* tag exists", () => {
    const deployment = withTitle();
    if (deployment.registry) deployment.registry.policyId = "1".repeat(56);

    const before = check(deployment, []);
    expect(before.inForce).toBe(false);
    expect(before.exitCode).toBe(0);
    expect(before.differences.map(({ field }) => field)).toContain("registry.policyId");
    expect(before.lines.join("\n")).toContain("DIFFERENT  registry.policyId");
    expect(before.lines.join("\n")).toContain("no validators-v* tag exists: the freeze is not in force yet");
    expect(before.lines.at(-1)).toMatch(/^WARNING: this would fail once the validators are frozen/);

    const after = check(deployment, ["validators-v1"]);
    expect(after.inForce).toBe(true);
    expect(after.exitCode).toBe(1);
    expect(after.differences).toEqual(before.differences);
    expect(after.lines.join("\n")).toContain("the freeze is in force (validators-v1)");
  });

  it("names every tag once a second freeze exists", () => {
    expect(check(deployed(), ["validators-v2", "validators-v1"]).lines.join("\n")).toContain(
      "in force (validators-v1, validators-v2)",
    );
  });
});

describe("the freeze check, rule 2: nothing recorded was changed since the base commit", () => {
  it("passes when nothing changed, and says so", () => {
    const result = check(withTitle(), TAG, withTitle());
    expect(result.exitCode).toBe(0);
    expect(result.changes).toEqual([]);
    expect(result.lines.join("\n")).toContain("nothing recorded at the base commit was changed");
  });

  it("takes a newly recorded title as a deployment, not as a change", () => {
    const result = check(withTitle(), TAG, deployed());
    expect(result.exitCode).toBe(0);
    expect(result.changes).toEqual([]);
    expect(recordChanges(emptyDeployment("preprod", blueprint), withTitle())).toEqual([]);
  });

  it("fails when a recorded hash was replaced, even by one that matches plutus.json", () => {
    // The base recorded another title; the file now records the one plutus.json gives.
    const base = withTitle();
    base.title = { ...titleSection(base), policyId: "4".repeat(56), scriptHash: "4".repeat(56) };
    const result = check(withTitle(), TAG, base);

    expect(result.differences).toEqual([]);
    expect(result.exitCode).toBe(1);
    expect(result.changes).toEqual([
      { field: "title.scriptHash", was: "4".repeat(56), is: titleSection(deployed()).scriptHash },
      { field: "title.policyId", was: "4".repeat(56), is: titleSection(deployed()).policyId },
    ]);
    expect(result.lines.join("\n")).toContain(
      `CHANGED    title.policyId: was ${"4".repeat(56)} at the base commit`,
    );
  });

  it.each([
    [
      "a reference-script output",
      (d: Deployment) => void (d.deposit && (d.deposit.referenceScript = ref("ee"))),
      "deposit.referenceScript.txHash",
    ],
    [
      "the Bootstrap transaction",
      (d: Deployment) => void (d.registry && (d.registry.bootstrapTx = "ee".repeat(32))),
      "registry.bootstrapTx",
    ],
    [
      "the registry seed",
      (d: Deployment) => void (d.registry && (d.registry.seed = ref("ee"))),
      "registry.seed.txHash",
    ],
    [
      "a title parameter",
      (d: Deployment) =>
        void (d.title = { ...titleSection(d), params: ["5".repeat(56), titleSection(d).params[1]] }),
      "title.params[0]",
    ],
    ["the trace level", (d: Deployment) => void (d.traceLevel = "compact"), "traceLevel"],
    [
      "the lock address",
      (d: Deployment) => void (d.alwaysFail.address = d.registry?.address ?? ""),
      "alwaysFail.address",
    ],
  ])("reports a change of %s", (_what, change, fieldName) => {
    const current = withTitle();
    change(current);
    expect(recordChanges(withTitle(), current).map(({ field }) => field)).toEqual([fieldName]);
  });

  it("reports a recorded validator that was removed", () => {
    const changes = recordChanges(withTitle(), deployed());
    expect(changes.map(({ field }) => field)).toContain("title.policyId");
    expect(changes.find(({ field }) => field === "title.policyId")?.is).toBe("nothing");
    expect(check(deployed(), TAG, withTitle()).exitCode).toBe(1);
  });

  it("only warns about a changed record while no tag exists", () => {
    const base = withTitle();
    if (base.deposit) base.deposit.referenceScript = ref("ee");
    const result = check(withTitle(), [], base);
    expect(result.changes).toHaveLength(1);
    expect(result.exitCode).toBe(0);
    expect(result.lines.at(-1)).toMatch(/^WARNING/);
  });

  it("says when there was no file at the base, and when no base was given", () => {
    expect(check(deployed(), TAG, null).lines.join("\n")).toContain("the base commit has no deployment file");
    expect(check(deployed(), TAG).lines.join("\n")).toContain("no base commit was given");
    expect(check(deployed(), TAG, null).exitCode).toBe(0);
  });
});

// --- The command, with git as a stand-in --------------------------------------------------------

type Git = {
  shallow?: string;
  tags?: string[];
  mergeBase?: string | null;
  baseFile?: string | null;
  fail?: string;
};

function io(git: Git = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const asked: string[] = [];
  const answers: FreezeIo = {
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    git: (args) => {
      asked.push(args.join(" "));
      const [command] = args;
      if (git.fail === command) return { status: 128, stdout: "" };
      if (command === "rev-parse") return { status: 0, stdout: `${git.shallow ?? "false"}\n` };
      if (command === "tag") return { status: 0, stdout: (git.tags ?? []).map((tag) => `${tag}\n`).join("") };
      if (command === "merge-base")
        return git.mergeBase == null
          ? { status: 1, stdout: "" }
          : { status: 0, stdout: `${git.mergeBase}\n` };
      if (command === "cat-file") return { status: git.baseFile == null ? 128 : 0, stdout: "" };
      if (command === "show") return { status: git.baseFile == null ? 128 : 0, stdout: git.baseFile ?? "" };
      return { status: 1, stdout: "" };
    },
  };
  return { answers, out, err, asked };
}

const scratch = mkdtempSync(join(tmpdir(), "cs-freeze-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

function fileWith(name: string, content: unknown): string {
  const path = join(scratch, name);
  writeFileSync(path, JSON.stringify(content));
  return path;
}

const REAL_DEPLOYMENT = resolve(ROOT, "deployments/preprod.json");
const realDeployment = (): Deployment => JSON.parse(readFileSync(REAL_DEPLOYMENT, "utf8")) as Deployment;
const BASE = "b".repeat(40);

describe("the command", () => {
  it("passes on the repository as it is: the committed blueprint and deployments/preprod.json", () => {
    for (const tags of [[], ["validators-v1"]]) {
      const run = io({ tags });
      expect(runFreezeCheck(["--network", "preprod"], run.answers)).toBe(0);
      expect(run.err).toEqual([]);
      expect(run.out[0]).toBe("validator freeze check: deployments/preprod.json against plutus.json");
      expect(run.out.join("\n")).toMatch(/unchanged: .*registry/);
      expect(run.out.at(-1)).toBe("ok: the deployed validators are unchanged");
    }
  });

  it("takes preprod when no network is named, and a lone -- from pnpm", () => {
    const run = io();
    expect(runFreezeCheck(["--"], run.answers)).toBe(0);
    expect(run.out[0]).toContain("deployments/preprod.json");
  });

  it("compares with the deployment file at the merge base of the base commit", () => {
    const run = io({ tags: TAG, mergeBase: "c".repeat(40), baseFile: readFileSync(REAL_DEPLOYMENT, "utf8") });
    expect(runFreezeCheck(["--network", "preprod", "--base", BASE], run.answers)).toBe(0);
    expect(run.asked).toEqual([
      "rev-parse --is-shallow-repository",
      "tag --list validators-v*",
      `merge-base ${BASE} HEAD`,
      `cat-file -e ${"c".repeat(40)}:deployments/preprod.json`,
      `show ${"c".repeat(40)}:deployments/preprod.json`,
    ]);
    expect(run.out.join("\n")).toContain("nothing recorded at the base commit was changed");
  });

  it("fails when a record differs from the base commit's and the freeze is in force", () => {
    const base = realDeployment();
    if (base.deposit) base.deposit.referenceScript = ref("ee");
    const git = { mergeBase: "c".repeat(40), baseFile: JSON.stringify(base) };

    const frozen = io({ ...git, tags: TAG });
    expect(runFreezeCheck(["--base", BASE], frozen.answers)).toBe(1);
    expect(frozen.out).toEqual([]);
    expect(frozen.err.join("\n")).toContain("CHANGED    deposit.referenceScript.txHash");

    const notYet = io({ ...git, tags: [] });
    expect(runFreezeCheck(["--base", BASE], notYet.answers)).toBe(0);
    expect(notYet.out.at(-1)).toMatch(/^WARNING/);
  });

  it("fails on a deployment file that no longer matches, and only warns before the first tag", () => {
    const changed = realDeployment();
    if (changed.registry) changed.registry.policyId = "1".repeat(56);
    const file = fileWith("changed-deployment.json", changed);

    const frozen = io({ tags: TAG });
    expect(runFreezeCheck(["--deployment", file], frozen.answers)).toBe(1);
    expect(frozen.err.join("\n")).toContain("DIFFERENT  registry.policyId");

    const notYet = io();
    expect(runFreezeCheck(["--deployment", file], notYet.answers)).toBe(0);
    expect(notYet.out.join("\n")).toContain("DIFFERENT  registry.policyId");
  });

  it("fails when a copy of the blueprint has a changed validator, and leaves the real one alone", () => {
    const before = readFileSync(BLUEPRINT_FILE, "utf8");
    const file = fileWith("changed-plutus.json", changedBlueprint("registry"));

    const run = io({ tags: TAG });
    expect(runFreezeCheck(["--blueprint", file], run.answers)).toBe(1);
    expect(run.err.join("\n")).toMatch(/DIFFERENT {2}registry\./);
    expect(readFileSync(BLUEPRINT_FILE, "utf8")).toBe(before);
  });

  it("does not compare when the base names no commit", () => {
    for (const base of ["", "0".repeat(40)]) {
      const run = io({ tags: TAG });
      expect(runFreezeCheck(["--base", base], run.answers)).toBe(0);
      expect(run.asked).toHaveLength(2);
      expect(run.out.join("\n")).toContain("no base commit was given");
    }
  });

  it("takes a base commit without a deployment file as nothing recorded", () => {
    const run = io({ tags: TAG, mergeBase: "c".repeat(40), baseFile: null });
    expect(runFreezeCheck(["--base", BASE], run.answers)).toBe(0);
    expect(run.out.join("\n")).toContain("the base commit has no deployment file");
  });

  it.each([
    ["an option it does not know", ["--force"], {}, /^usage: check-validator-freeze/],
    ["a network that is not a test network", ["--network", "mainnet"], {}, /test networks only/],
    ["a shallow clone", [], { shallow: "true" }, /shallow clone/],
    ["git that cannot be asked", [], { fail: "rev-parse" }, /could not be asked/],
    ["tags that cannot be listed", [], { fail: "tag" }, /could not list the tags/],
    [
      "a base commit git does not know",
      ["--base", BASE],
      { mergeBase: null },
      /does not know the base commit/,
    ],
    [
      "a base file that is not a deployment file",
      ["--base", BASE],
      { mergeBase: "c".repeat(40), baseFile: "{}" },
      /cannot be read as a deployment file/,
    ],
    [
      "a blueprint that is not there",
      ["--blueprint", join(scratch, "missing.json")],
      {},
      /cannot read the blueprint/,
    ],
    [
      "a deployment file that is not there",
      ["--deployment", join(scratch, "missing.json")],
      {},
      /cannot read the deployment file/,
    ],
    [
      "--base together with --deployment",
      ["--base", BASE, "--deployment", REAL_DEPLOYMENT],
      {},
      /cannot be used with --deployment/,
    ],
  ])("ends with status 2, never a pass, on %s", (_what, argv, git: Git, message) => {
    const run = io({ tags: TAG, ...git });
    expect(runFreezeCheck(argv, run.answers)).toBe(2);
    expect(run.out).toEqual([]);
    expect(run.err.join("\n")).toMatch(message);
  });
});
