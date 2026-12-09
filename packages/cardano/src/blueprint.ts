import { readFileSync } from "node:fs";

import {
  applyCborEncoding,
  applyParamsToScript,
  resolveScriptHash,
  serializePlutusScript,
} from "@meshsdk/core";
import { z } from "zod";

import type { PlutusJson } from "./plutus-json.js";

/*
 * The Aiken blueprint (contracts/cardano/plutus.json): load it, check it was built by the pinned
 * compiler for Plutus V3, apply parameters, and work out script hashes and addresses.
 * First version (#10); #24 hardens it so services, deploy and CI share one implementation.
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
    }),
  ),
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

export function loadBlueprint(path: string): Blueprint {
  return parseBlueprint(JSON.parse(readFileSync(path, "utf8")) as unknown);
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

/**
 * Applies `params` to the validator named `title` ("registry.registry.mint", say: every handler
 * of one validator shares its code). With no parameters the code is used as compiled.
 */
export function applyScript(blueprint: Blueprint, title: string, params: PlutusJson[] = []): AppliedScript {
  const validator = blueprint.validators.find((entry) => entry.title === title);
  if (!validator?.compiledCode || !validator.hash)
    throw new BlueprintError(`plutus.json has no validator "${title}"`);
  const code =
    params.length === 0
      ? applyCborEncoding(validator.compiledCode)
      : applyParamsToScript(validator.compiledCode, params, "JSON");
  return { code, hash: resolveScriptHash(code, "V3"), blueprintHash: validator.hash };
}

/** The script's enterprise address (no staking part) on the given network. */
export function scriptAddress(code: string, networkId: 0 | 1): string {
  // Mesh types the address as `any`; it is a bech32 string.
  const address: unknown = serializePlutusScript({ code, version: "V3" }, undefined, networkId).address;
  if (typeof address !== "string") throw new BlueprintError("Mesh gave no script address");
  return address;
}
