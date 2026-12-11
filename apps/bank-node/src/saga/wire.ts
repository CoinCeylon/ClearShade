/*
 * Putting the saga together for a running node (#31): what it needs from the Cardano deployment
 * record, and its loop.
 */
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";

import { PREPROD_SLOT_CONFIG } from "@clearshade/cardano/codecs";
import { z } from "zod";

import { addressHex } from "../chain/address.js";
import { ChainReadError, createCardanoReader, type KoiosFetch } from "../chain/cardano-reader.js";
import type { ChainReader } from "../chain/reader.js";
import { logOnlyCoreBanking } from "../core-banking.js";
import { createReleaseGuard } from "../policy/release-guard.js";
import { recover } from "./recovery.js";
import { createSagaRunner, type SagaRunner } from "./runner.js";
import type { CardanoSettings, SagaDeps } from "./types.js";

const hash28 = z.string().regex(/^[0-9a-f]{56}$/);
const testAddress = z.string().regex(/^addr_test1[02-9ac-hj-np-z]{50,110}$/);
const outRef = z.object({
  txHash: z.string().regex(/^[0-9a-f]{64}$/),
  outputIndex: z.number().int().nonnegative(),
});

/**
 * What the saga reads of deployments/preprod.json. The registry is there since #10. The title
 * entry is written by #26; until it is, `title` is null and the node lends against the claim
 * alone. Its shape is taken to be the registry's: a policy ID, an address, a reference script.
 */
const CardanoDeployment = z.looseObject({
  network: z.literal("preprod"),
  registry: z.looseObject({ policyId: hash28, address: testAddress }).nullable(),
  title: z
    .looseObject({ policyId: hash28, address: testAddress, referenceScript: outRef })
    .nullable()
    .catch(null),
  deposit: z
    .looseObject({
      policyId: hash28,
      assetName: z.string().regex(/^(?:[0-9a-f]{2}){0,32}$/),
      referenceScript: outRef,
    })
    .nullable()
    .catch(null),
});

export type CardanoWiring = {
  chain: ChainReader;
  /** Null when the node cannot pledge: no title contract yet, or no fee sponsor configured. */
  settings: CardanoSettings | null;
  /** The tUSD-D token and the output holding its script, when it is deployed. */
  deposit: { unit: string; scriptRef: { txHash: string; outputIndex: number } } | null;
};

/** A chain that cannot be read: the registry is not deployed. Every read fails with a code. */
const noChain = (): ChainReader => {
  const fail = () => Promise.reject(new ChainReadError("cardano_not_deployed"));
  return { titleByToken: fail, registry: fail, confirmations: fail, outputs: fail, tipSlot: fail };
};

export function cardanoWiring(input: {
  deployment: unknown;
  koiosUrl: string;
  koiosApiToken?: string | undefined;
  feeSponsorAddress?: string | undefined;
  explorerTxUrl: string;
  fetch?: KoiosFetch;
}): CardanoWiring {
  const deployment = CardanoDeployment.parse(input.deployment);
  if (deployment.registry === null) return { chain: noChain(), settings: null, deposit: null };
  const deposit = deployment.deposit
    ? {
        unit: deployment.deposit.policyId + deployment.deposit.assetName,
        scriptRef: deployment.deposit.referenceScript,
      }
    : null;
  const { title } = deployment;

  const chain = createCardanoReader({
    koiosUrl: input.koiosUrl,
    koiosApiToken: input.koiosApiToken,
    // Without a title contract no title can be read: the registry's own policy stands in, and
    // no title token exists under it.
    titlePolicyId: title?.policyId ?? deployment.registry.policyId,
    titleAddress: title?.address ?? deployment.registry.address,
    registryPolicyId: deployment.registry.policyId,
    registryAddress: deployment.registry.address,
    ...(input.fetch ? { fetch: input.fetch } : {}),
  });
  if (title === null || input.feeSponsorAddress === undefined) return { chain, settings: null, deposit };
  return {
    chain,
    deposit,
    settings: {
      titlePolicyId: title.policyId,
      titleAddress: addressHex(title.address),
      titleScriptRef: title.referenceScript,
      feeSponsorAddress: addressHex(input.feeSponsorAddress),
      slotConfig: PREPROD_SLOT_CONFIG,
      explorerTxUrl: input.explorerTxUrl,
    },
  };
}

export const readCardanoDeployment = (path: string): unknown =>
  JSON.parse(readFileSync(path, "utf8")) as unknown;

export type SagaParts = Omit<SagaDeps, "release" | "coreBanking" | "random" | "clock" | "midnight"> & {
  midnight: SagaDeps["midnight"] & {
    /** The bank's full registry client, for the release guard alone. */
    releaser: Parameters<typeof createReleaseGuard>[0]["registry"];
  };
  coreBanking?: SagaDeps["coreBanking"];
};

/** The saga of a running node: real time, real randomness, the release guard, the loop. */
export function createSaga(parts: SagaParts): {
  deps: SagaDeps;
  runner: SagaRunner;
  start(): void;
  stop(): Promise<void>;
} {
  const { midnight, ...rest } = parts;
  const deps: SagaDeps = {
    ...rest,
    midnight: {
      reader: midnight.reader,
      registry: () => midnight.registry(),
      maxClaimLife: () => midnight.maxClaimLife(),
    },
    release: createReleaseGuard({ chain: parts.chain, registry: midnight.releaser }),
    coreBanking: parts.coreBanking ?? logOnlyCoreBanking(parts.log),
    clock: Date.now,
    random: (bytes) => Uint8Array.from(randomBytes(bytes)),
  };
  const runner = createSagaRunner(deps);
  let started: Promise<void> = Promise.resolve();
  return {
    deps,
    runner,
    start() {
      // Recovery first, then the loop. A chain that cannot be read yet does not stop the node:
      // each saga is looked at again by the loop.
      started = recover(deps)
        .catch(() => {
          parts.log.warn({}, "saga recovery could not run; the loop will look at every saga");
        })
        .then(() => {
          runner.start();
        });
    },
    async stop() {
      await started;
      await runner.stop();
    },
  };
}
