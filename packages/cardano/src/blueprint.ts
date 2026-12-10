import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import {
  applyCborEncoding,
  applyParamsToScript,
  resolveScriptHash,
  serializePlutusScript,
} from "@meshsdk/core";
import { z } from "zod";

import { DEPOSIT_ASSET_NAME, REGISTRY_ASSET_NAME } from "./assets.js";
import { parseDeployment, type Deployment } from "./deployment.js";
import { bytes, outputReference, type PlutusJson } from "./plutus-json.js";

/*
 * The Aiken blueprint (contracts/cardano/plutus.json): load it, check it was built by the pinned
 * compiler for Plutus V3, apply parameters, and work out script hashes and addresses. Then the
 * deployment check: everything recorded in deployments/<network>.json is worked out again from
 * the blueprint and compared, and a service refuses to start on any difference.
 *
 * Nothing here names the validators. Which validators exist, what parameters each takes and in
 * what order are read from the blueprint, so a validator added to plutus.json is loaded, applied
 * and checked without a change here.
 *
 * This file reads the file system and uses Mesh. The codecs (`@clearshade/cardano/codecs`) do
 * neither and are what a browser imports.
 */

export const AIKEN_VERSION = "1.1.24";

/**
 * How plutus.json is built (`aiken build`, whose default is silent; CI builds the same way).
 * A different trace level changes every script hash, so it is recorded with each deployment.
 */
export const TRACE_LEVEL = "silent";

const hex = z.string().regex(/^(?:[0-9a-f]{2})+$/);

const BlueprintSchema = z.object({
  preamble: z.object({
    plutusVersion: z.literal("v3"),
    compiler: z.object({ name: z.literal("Aiken"), version: z.string() }),
  }),
  validators: z.array(
    z.object({
      title: z.string(),
      compiledCode: hex.optional(),
      hash: z
        .string()
        .regex(/^[0-9a-f]{56}$/)
        .optional(),
      parameters: z
        .array(z.object({ title: z.string().optional(), schema: z.record(z.string(), z.unknown()) }))
        .optional(),
    }),
  ),
  definitions: z.record(z.string(), z.unknown()).optional(),
});

export type Blueprint = z.infer<typeof BlueprintSchema>;

export class BlueprintError extends Error {
  override name = "BlueprintError";
}

/** Checks the blueprint's shape, its Plutus version and the compiler that built it. */
export function parseBlueprint(json: unknown): Blueprint {
  const parsed = BlueprintSchema.safeParse(json);
  if (!parsed.success)
    throw new BlueprintError(`plutus.json is not an Aiken V3 blueprint: ${parsed.error.message}`);
  const version = parsed.data.preamble.compiler.version;
  if (version !== `v${AIKEN_VERSION}` && !version.startsWith(`v${AIKEN_VERSION}+`))
    throw new BlueprintError(
      `plutus.json was built by Aiken ${version}; rebuild it with Aiken ${AIKEN_VERSION}`,
    );
  return parsed.data;
}

/** From packages/cardano/src (or dist) up to the repository root. */
const REPOSITORY_ROOT = new URL("../../../", import.meta.url);

/** Where the committed blueprint is: contracts/cardano/plutus.json. */
export const BLUEPRINT_PATH = fileURLToPath(new URL("contracts/cardano/plutus.json", REPOSITORY_ROOT));

/** Where the deployment file of a network is: deployments/<network>.json. */
export const deploymentPath = (network: Deployment["network"]): string =>
  fileURLToPath(new URL(`deployments/${network}.json`, REPOSITORY_ROOT));

function readJson(path: string, what: string): unknown {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    throw new BlueprintError(`cannot read ${what} at ${path}`);
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new BlueprintError(`${what} at ${path} is not JSON`);
  }
}

/** Reads and checks a blueprint: the repository's own unless a path is given. */
export function loadBlueprint(path: string = BLUEPRINT_PATH): Blueprint {
  return parseBlueprint(readJson(path, "the blueprint"));
}

// --- Validators -------------------------------------------------------------------------------

/** A parameter of a validator, as the blueprint declares it. */
export type BlueprintParameter = {
  /** The parameter's name in the Aiken source: `registry_policy`. */
  name: string;
  /** What it is, read from the blueprint's definitions. */
  kind: "bytes" | "integer" | "constructor" | "other";
  /** The name of its type in the blueprint: `PolicyId`, `OutputReference`. */
  type: string;
};

/** One validator of the blueprint: all of its handlers share one compiled script. */
export type BlueprintValidator = {
  /** `<module>.<validator>`, the part of the blueprint titles before the handler: `registry.registry`. */
  key: string;
  /** The validator's name in the Aiken source: `registry`. */
  name: string;
  /** The handlers the blueprint lists: `mint`, `spend`, `else`. */
  handlers: string[];
  compiledCode: string;
  /** The hash of the compiled code before any parameter is applied, as plutus.json records it. */
  hash: string;
  parameters: BlueprintParameter[];
};

/** Resolves `#/definitions/cardano~1assets~1PolicyId` in the blueprint's definitions. */
function parameterOf(
  blueprint: Blueprint,
  raw: NonNullable<Blueprint["validators"][number]["parameters"]>[number],
) {
  const name = raw.title ?? "";
  const ref = raw.schema.$ref;
  const pointer = typeof ref === "string" && ref.startsWith("#/definitions/") ? ref.slice(14) : undefined;
  const key = pointer?.replaceAll("~1", "/").replaceAll("~0", "~");
  const definition: unknown = key === undefined ? raw.schema : blueprint.definitions?.[key];
  const record = (typeof definition === "object" && definition !== null ? definition : {}) as Record<
    string,
    unknown
  >;
  const kind: BlueprintParameter["kind"] =
    record.dataType === "bytes"
      ? "bytes"
      : record.dataType === "integer"
        ? "integer"
        : Array.isArray(record.anyOf) || record.dataType === "constructor"
          ? "constructor"
          : "other";
  const type = typeof record.title === "string" ? record.title : (key ?? "");
  return { name, kind, type } satisfies BlueprintParameter;
}

/**
 * The validators of a blueprint. plutus.json has one entry per handler (`title.title.mint`,
 * `title.title.spend`, `title.title.else`), all with the same compiled code; this gives one per
 * validator and refuses a blueprint whose handlers disagree.
 */
export function blueprintValidators(blueprint: Blueprint): BlueprintValidator[] {
  const validators = new Map<string, BlueprintValidator>();
  for (const entry of blueprint.validators) {
    const parts = entry.title.split(".");
    const [moduleName, name, handler] = parts;
    if (parts.length !== 3 || !moduleName || !name || !handler)
      throw new BlueprintError(
        `plutus.json has a validator titled "${entry.title}", not <module>.<validator>.<handler>`,
      );
    if (!entry.compiledCode || !entry.hash)
      throw new BlueprintError(
        `plutus.json has no compiled code for "${entry.title}"; build it with \`aiken build\``,
      );
    const key = `${moduleName}.${name}`;
    const parameters = (entry.parameters ?? []).map((parameter) => parameterOf(blueprint, parameter));
    const known = validators.get(key);
    if (!known) {
      validators.set(key, {
        key,
        name,
        handlers: [handler],
        compiledCode: entry.compiledCode,
        hash: entry.hash,
        parameters,
      });
      continue;
    }
    if (
      known.compiledCode !== entry.compiledCode ||
      known.hash !== entry.hash ||
      JSON.stringify(known.parameters) !== JSON.stringify(parameters)
    )
      throw new BlueprintError(`plutus.json: the handlers of "${key}" do not share one script`);
    known.handlers.push(handler);
  }
  return [...validators.values()];
}

/**
 * One validator, named by its Aiken name (`registry`), by `<module>.<validator>`
 * (`registry.registry`) or by the blueprint title of any of its handlers (`registry.registry.mint`).
 */
export function findValidator(blueprint: Blueprint, name: string): BlueprintValidator {
  const validators = blueprintValidators(blueprint);
  const matches = validators.filter(
    (validator) =>
      validator.key === name ||
      validator.name === name ||
      validator.handlers.some((handler) => `${validator.key}.${handler}` === name),
  );
  const [found] = matches;
  if (!found) throw new BlueprintError(`plutus.json has no validator "${name}"`);
  if (matches.length > 1)
    throw new BlueprintError(
      `plutus.json has ${matches.length} validators named "${name}"; give <module>.<validator>`,
    );
  return found;
}

/** A validator ready to use. */
export type AppliedScript = {
  /** The script CBOR as Mesh and the ledger take it. */
  code: string;
  /** The script hash, which is also the policy ID of a minting policy. */
  hash: string;
  /** The hash of the compiled code before parameters were applied, as plutus.json records it. */
  blueprintHash: string;
};

/** The hash of a script given as Mesh takes it (`AppliedScript.code`): 28 bytes, Plutus V3. */
export function scriptHash(code: string): string {
  return resolveScriptHash(code, "V3");
}

/** The script's enterprise address (payment credential = the script, no staking part). */
export function enterpriseScriptAddress(code: string, networkId: 0 | 1): string {
  // Mesh types the address as `any`; it is a bech32 string.
  const address: unknown = serializePlutusScript({ code, version: "V3" }, undefined, networkId).address;
  if (typeof address !== "string") throw new BlueprintError("Mesh gave no script address");
  return address;
}

/** The same as `enterpriseScriptAddress`: the name the deploy script (#10) uses. */
export const scriptAddress = enterpriseScriptAddress;

function checkParameter(
  validator: BlueprintValidator,
  parameter: BlueprintParameter,
  value: PlutusJson,
): void {
  const refuse = (expected: string) =>
    new BlueprintError(
      `${validator.name}: parameter ${parameter.name} (${parameter.type}) must be ${expected}`,
    );
  // Own properties only: every object inherits a `constructor` function.
  const has = (key: string) => typeof value === "object" && value !== null && Object.hasOwn(value, key);
  if (parameter.kind === "bytes") {
    if (!("bytes" in value) || typeof value.bytes !== "string" || !/^(?:[0-9a-f]{2})*$/.test(value.bytes))
      throw refuse("bytes in lower-case hexadecimal");
    if (parameter.type === "PolicyId" && value.bytes.length !== 56) throw refuse("a 28-byte policy ID");
  } else if (parameter.kind === "integer") {
    if (!has("int")) throw refuse("an integer");
  } else if (parameter.kind === "constructor") {
    if (!has("constructor")) throw refuse("a constructor");
  }
}

/**
 * Applies parameters to a validator and gives the script, its hash and the blueprint's own hash.
 *
 * Parameters are given in the blueprint's order, or by name (`{ registry_policy: …,
 * deposit_policy: … }`), which cannot be given in the wrong order. Their number, names and kinds
 * are checked against what the blueprint declares: `registry` takes the seed `OutputReference`,
 * `deposit` the registry policy ID, `title` the registry policy ID then the deposit policy ID.
 * With no parameters the code is used as compiled.
 */
export function applyParams(
  blueprint: Blueprint,
  name: string,
  params: PlutusJson[] | Record<string, PlutusJson> = [],
): AppliedScript {
  const validator = findValidator(blueprint, name);
  const declared = validator.parameters;
  let values: PlutusJson[];
  if (Array.isArray(params)) {
    values = params;
  } else {
    const given = Object.keys(params);
    const unknown = given.filter((key) => !declared.some((parameter) => parameter.name === key));
    const missing = declared.filter((parameter) => !Object.hasOwn(params, parameter.name));
    if (unknown.length > 0 || missing.length > 0)
      throw new BlueprintError(
        `${validator.name} takes the parameters [${declared.map((parameter) => parameter.name).join(", ")}], not [${given.join(", ")}]`,
      );
    values = declared.map((parameter) => params[parameter.name] as PlutusJson);
  }
  if (values.length !== declared.length)
    throw new BlueprintError(
      `${validator.name} takes ${declared.length} ${declared.length === 1 ? "parameter" : "parameters"} [${declared
        .map((parameter) => parameter.name)
        .join(", ")}], not ${values.length}`,
    );
  declared.forEach((parameter, index) => checkParameter(validator, parameter, values[index] as PlutusJson));

  // Mesh adds the CBOR wrapping in both cases; the compiled code is never wrapped by hand.
  const code =
    values.length === 0
      ? applyCborEncoding(validator.compiledCode)
      : applyParamsToScript(validator.compiledCode, values, "JSON");
  return { code, hash: scriptHash(code), blueprintHash: validator.hash };
}

/**
 * The same as `applyParams` with parameters in order: the name the deploy script (#10) uses,
 * with the blueprint title of a handler ("registry.registry.mint").
 */
export function applyScript(blueprint: Blueprint, title: string, params: PlutusJson[] = []): AppliedScript {
  return applyParams(blueprint, title, params);
}

/**
 * The hash Mesh works out for each validator's code as compiled, beside the hash plutus.json
 * records for it. They differ only if the code was wrapped in CBOR once too often or too few
 * times, or if the file was edited by hand.
 */
export function blueprintHashes(
  blueprint: Blueprint,
): { name: string; recorded: string; computed: string }[] {
  return blueprintValidators(blueprint).map((validator) => ({
    name: validator.name,
    recorded: validator.hash,
    computed: scriptHash(applyCborEncoding(validator.compiledCode)),
  }));
}

// --- The deployment check ---------------------------------------------------------------------

/** Reads and checks deployments/<network>.json (or the file at `path`). */
export function loadDeployment(
  network: Deployment["network"],
  path: string = deploymentPath(network),
): Deployment {
  let deployment: Deployment;
  try {
    deployment = parseDeployment(readJson(path, "the deployment file"));
  } catch (error) {
    if (error instanceof BlueprintError) throw error;
    throw new BlueprintError(
      `the deployment file at ${path} is not in the expected form: ${error instanceof Error ? error.message : "unknown error"}`,
    );
  }
  if (deployment.network !== network)
    throw new BlueprintError(`the deployment file at ${path} is for ${deployment.network}, not ${network}`);
  return deployment;
}

/** One thing recorded in the deployment file that the blueprint does not give. */
export type DeploymentDifference = {
  /** Where in the deployment file: `registry.policyId`. */
  field: string;
  /** What the file records. */
  recorded: string;
  /** What plutus.json and the recorded parameters give. */
  computed: string;
};

export class DeploymentMismatchError extends Error {
  override name = "DeploymentMismatchError";
  constructor(readonly differences: DeploymentDifference[]) {
    super(
      [
        "the deployment file does not match plutus.json (the validators changed since deployment, or the file was edited):",
        ...differences.map(
          (difference) =>
            `  ${difference.field}: recorded ${difference.recorded}, computed ${difference.computed}`,
        ),
      ].join("\n"),
    );
  }
}

/** A deployed validator, worked out again from the blueprint. */
export type VerifiedScript = AppliedScript & {
  /** The enterprise address of the script on the deployment's network. */
  address: string;
};

export type VerifiedDeployment = {
  /** The scripts of every deployed validator, by its key in the deployment file. */
  scripts: Record<string, VerifiedScript>;
  /** Validators the blueprint has that the deployment file does not record yet. */
  notDeployed: string[];
};

/** `always_fail` in Aiken is `alwaysFail` in the deployment file. */
const camelCase = (name: string) => name.replace(/_([a-z0-9])/g, (_, letter: string) => letter.toUpperCase());
const snakeCase = (name: string) => name.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);

/** The fields of a deployment file that are settings, not validators. */
const SETTINGS = ["network", "networkId", "aiken", "traceLevel"];

/** The asset names the validators fix, which the deployment file repeats. */
const ASSET_NAMES: Record<string, string> = { registry: REGISTRY_ASSET_NAME, deposit: DEPOSIT_ASSET_NAME };

const show = (value: unknown): string =>
  value === undefined ? "nothing" : typeof value === "string" ? value : JSON.stringify(value);

/**
 * Works out every hash, policy ID and address again from plutus.json and the parameters recorded
 * in the deployment file, and compares them with what the file records, field by field. Throws
 * `DeploymentMismatchError` listing every difference. Every service calls this before it starts
 * listening and exits when it throws.
 *
 * Checked for each recorded validator: its parameters (a parameter named `<x>_policy` must be the
 * recorded policy ID of validator `x`; `seed` is the recorded seed), `scriptHash`, `policyId`,
 * `address`, `blueprintHash` and `assetName`; and the build settings. Not checked, because only
 * the chain can say: `bootstrapTx` and the `referenceScript` outputs.
 */
export function verifyDeployment(blueprint: Blueprint, deployment: Deployment): VerifiedDeployment {
  const differences: DeploymentDifference[] = [];
  const differ = (field: string, recorded: unknown, computed: string) => {
    if (recorded !== computed) differences.push({ field, recorded: show(recorded), computed });
  };
  const file = deployment as Record<string, unknown>;
  const component = (key: string): Record<string, unknown> | undefined => {
    const value = file[key];
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  };

  differ("aiken", deployment.aiken, AIKEN_VERSION);
  differ("traceLevel", deployment.traceLevel, TRACE_LEVEL);
  for (const { name, recorded, computed } of blueprintHashes(blueprint))
    differ(`plutus.json ${name}.hash`, recorded, computed);

  const validators = blueprintValidators(blueprint);
  const scripts: Record<string, VerifiedScript> = {};
  const notDeployed: string[] = [];

  for (const validator of validators) {
    const key = camelCase(validator.name);
    const recorded = component(key);
    if (!recorded) {
      notDeployed.push(key);
      continue;
    }

    // The parameters: what the file records, checked against what the parameter's name says it is.
    const listed = Array.isArray(recorded.params) ? (recorded.params as unknown[]) : undefined;
    if (listed && listed.length !== validator.parameters.length)
      differ(`${key}.params`, listed, `${validator.parameters.length} parameters`);
    const values: PlutusJson[] = [];
    validator.parameters.forEach((parameter, index) => {
      const where = `${key}.params[${index}] (${parameter.name})`;
      if (parameter.kind === "constructor" && parameter.type === "OutputReference") {
        const seed = recorded[parameter.name] as Record<string, unknown> | undefined;
        if (typeof seed?.txHash === "string" && typeof seed.outputIndex === "number")
          values.push(outputReference(seed.txHash, seed.outputIndex));
        else differ(`${key}.${parameter.name}`, seed, "an output reference");
        return;
      }
      if (parameter.kind !== "bytes") {
        differ(where, listed?.[index], `a parameter of type ${parameter.type}, which this check cannot read`);
        return;
      }
      const source = parameter.name.endsWith("_policy") ? camelCase(parameter.name.slice(0, -7)) : undefined;
      const expected = source === undefined ? undefined : component(source)?.policyId;
      const given = listed ? listed[index] : expected;
      if (source !== undefined && typeof expected !== "string")
        differ(where, given, `the policy ID of ${source}, which is not recorded`);
      else if (typeof expected === "string") differ(where, given, expected);
      if (typeof given === "string" && /^(?:[0-9a-f]{2})*$/.test(given)) values.push(bytes(given));
      else if (source === undefined) differ(where, given, "bytes in hexadecimal");
    });
    if (values.length !== validator.parameters.length) continue;

    let script: AppliedScript;
    try {
      script = applyParams(blueprint, validator.key, values);
    } catch (error) {
      differ(
        `${key}.params`,
        listed,
        error instanceof Error ? error.message : "parameters that can be applied",
      );
      continue;
    }
    const address = enterpriseScriptAddress(script.code, deployment.networkId);
    scripts[key] = { ...script, address };

    if (!("scriptHash" in recorded) && !("policyId" in recorded))
      differ(`${key}.scriptHash`, undefined, script.hash);
    if ("scriptHash" in recorded) differ(`${key}.scriptHash`, recorded.scriptHash, script.hash);
    if ("policyId" in recorded) differ(`${key}.policyId`, recorded.policyId, script.hash);
    if ("address" in recorded) differ(`${key}.address`, recorded.address, address);
    if ("blueprintHash" in recorded)
      differ(`${key}.blueprintHash`, recorded.blueprintHash, script.blueprintHash);
    const assetName = ASSET_NAMES[key];
    if (assetName !== undefined && "assetName" in recorded)
      differ(`${key}.assetName`, recorded.assetName, assetName);
  }

  // A validator the file records that plutus.json no longer has.
  for (const key of Object.keys(file))
    if (
      !SETTINGS.includes(key) &&
      component(key) &&
      !validators.some((validator) => camelCase(validator.name) === key)
    )
      differences.push({
        field: key,
        recorded: "a deployed validator",
        computed: `no validator "${snakeCase(key)}" in plutus.json`,
      });

  if (differences.length > 0) throw new DeploymentMismatchError(differences);
  return { scripts, notDeployed };
}

/**
 * What a service does first: load the blueprint and the network's deployment file, and check one
 * against the other. Throws (`BlueprintError`, `DeploymentMismatchError`) rather than return
 * something unchecked; the caller lets that end the process before it listens on any port.
 */
export function loadVerifiedDeployment(
  network: Deployment["network"],
  paths: { blueprint?: string; deployment?: string } = {},
): { blueprint: Blueprint; deployment: Deployment; verified: VerifiedDeployment } {
  const blueprint = loadBlueprint(paths.blueprint);
  const deployment = loadDeployment(network, paths.deployment);
  return { blueprint, deployment, verified: verifyDeployment(blueprint, deployment) };
}
