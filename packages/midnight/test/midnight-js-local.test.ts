import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  Contract,
  MAX_CLAIM_LIFE,
  pureCircuits,
  toBlockTime,
  toHex,
  withClaimSecret,
  witnesses,
  type RegistryPrivateState,
} from "@clearshade/financing-registry";
import { FinancingRegistrySimulator } from "@clearshade/financing-registry/simulator";
import { createUnprovenCallTxFromInitialStates } from "@midnightntwrk/midnight-js-contracts";
import { NodeZkConfigProvider } from "@midnightntwrk/midnight-js-node-zk-config-provider";
import { LedgerParameters, ZswapChainState, ZswapSecretKeys } from "@midnightntwrk/midnight-js-protocol/v9";
import { CompiledContract } from "@midnightntwrk/midnight-js-protocol/v9/compact-js";
import {
  SerializedContractState,
  SerializedLedgerParameters,
  SerializedZswapChainState,
} from "@midnightntwrk/midnight-js-types";
import { beforeAll, describe, expect, it } from "vitest";

import {
  ClaimExists,
  ClaimExpired,
  ClaimNotFound,
  ExpiryBeyondCap,
  midnightConfig,
  NotAMember,
  NotClaimOwner,
  RegistryRefusal,
  StaleRegisteredAt,
  toMidnightError,
  type MidnightError,
} from "../src/index.js";
import { memberLeafOf } from "../src/registry-entry.js";
import {
  ADMIN_SECRET,
  BANK_A,
  BANK_B,
  CLAIM_SECRET_A,
  CLAIM_SECRET_B,
  filled,
  KEY,
  OTHER_KEY,
  OUTSIDER,
  WEEK,
} from "./fixtures.js";

/*
 * As far as Midnight.js 6 goes without a network: its own call builder
 * (`createUnprovenCallTxFromInitialStates`, what `submitCallTx` runs first) executes a circuit
 * of the compiled contract with our witnesses and private state against the serialised state of
 * a simulated registry, and assembles the unproven transaction. No proof is made, nothing is
 * balanced, signed or sent: those need the proof server, a wallet and a node.
 *
 * This is where a refusal by the contract is seen as Midnight.js really raises it.
 */

const config = midnightConfig("undeployed");
const CIRCUITS = ["addMember", "removeMember", "registerClaim", "renewClaim", "releaseClaim"] as const;
const ADDRESS = "02".repeat(32);

const compiled = CompiledContract.make<Contract<RegistryPrivateState>>("FinancingRegistry", Contract).pipe(
  CompiledContract.withWitnesses(witnesses),
  CompiledContract.withCompiledFileAssets(config.zkConfigPath),
);
// The keys of a wallet that exists nowhere: derived from 32 bytes of 0x01.
const walletKeys = ZswapSecretKeys.fromSeed(filled(1));
// The verifier keys a deployment registers on chain: the committed ones.
const verifierKeys = Object.fromEntries(
  CIRCUITS.map((circuit) => [
    circuit,
    readFileSync(join(config.zkConfigPath, "keys", `${circuit}.verifier`)),
  ]),
);

type Call =
  | { circuitId: "addMember"; args: [Uint8Array] }
  | { circuitId: "removeMember"; args: [bigint] }
  | { circuitId: "registerClaim"; args: [Uint8Array, bigint, bigint] }
  | { circuitId: "renewClaim"; args: [Uint8Array, bigint] }
  | { circuitId: "releaseClaim"; args: [Uint8Array] };

/** Builds the unproven transaction of one call, as Midnight.js does before it asks for a proof. */
function build(simulator: FinancingRegistrySimulator, as: RegistryPrivateState, call: Call) {
  return createUnprovenCallTxFromInitialStates(
    new NodeZkConfigProvider<string>(config.zkConfigPath),
    {
      compiledContract: compiled,
      contractAddress: ADDRESS,
      ...call,
      coinPublicKey: walletKeys.coinPublicKey,
      initialContractState: SerializedContractState.fromBytes("v9", simulator.serializedState(verifierKeys)),
      initialZswapChainState: SerializedZswapChainState.fromBytes("v9", new ZswapChainState().serialize()),
      ledgerParameters: SerializedLedgerParameters.fromBytes(
        "v9",
        LedgerParameters.initialParameters().serialize(),
      ),
      config: { networkId: "undeployed", ttlSeconds: 3_600 },
      initialPrivateState: as,
    },
    walletKeys.encryptionPublicKey,
  );
}

/** Every byte string anywhere inside `value`, as hex. */
function bytesIn(value: unknown): string[] {
  const found: string[] = [];
  const seen = new Set<object>();
  const walk = (item: unknown): void => {
    if (item instanceof Uint8Array) {
      found.push(toHex(item));
      return;
    }
    if (item === null || typeof item !== "object" || seen.has(item)) return;
    seen.add(item);
    if (item instanceof Map) {
      for (const [key, entry] of item) {
        walk(key);
        walk(entry);
      }
    } else if (Array.isArray(item)) item.forEach(walk);
    else Object.values(item).forEach(walk);
  };
  walk(value);
  return found;
}

const bank = (memberSecret: Uint8Array, claimSecret: Uint8Array, key = KEY): RegistryPrivateState =>
  withClaimSecret({ memberSecret, claimSecrets: {} }, key, claimSecret);

/** The mapped error of a call that must fail. */
async function refused(call: Promise<unknown>, secrets: Uint8Array[] = []): Promise<MidnightError> {
  let failure: unknown;
  try {
    await call;
  } catch (error) {
    failure = error;
  }
  if (failure === undefined) throw new Error("expected Midnight.js to refuse the call, and it built it");
  return toMidnightError(failure, { secrets });
}

describe("Midnight.js builds the registry's calls from the compiled contract", () => {
  // The call builder runs the circuit at the wall clock, so the simulated ledger lives there too.
  const now = toBlockTime(Date.now());
  let empty: FinancingRegistrySimulator;
  let claimed: FinancingRegistrySimulator;

  beforeAll(async () => {
    const withMembers = async () => {
      const simulator = await FinancingRegistrySimulator.deploy({
        admin: { adminSecret: ADMIN_SECRET, claimSecrets: {} },
        parties: { "bank-a": bank(BANK_A, CLAIM_SECRET_A) },
        life: MAX_CLAIM_LIFE,
        blockTime: now,
      });
      await simulator.addMember(memberLeafOf(BANK_A));
      await simulator.addMember(memberLeafOf(BANK_B));
      return simulator;
    };
    empty = await withMembers();
    claimed = await withMembers();
    await claimed.as("bank-a").registerClaim(KEY, now, now + WEEK);
  });

  it("builds registerClaim with the bank's witnesses, and keeps the secrets out of its public part", async () => {
    const data = await build(empty, bank(BANK_A, CLAIM_SECRET_A), {
      circuitId: "registerClaim",
      args: [KEY, now, now + WEEK],
    });
    expect(data.private.unprovenTx).toBeDefined();

    const publicBytes = bytesIn([data.public.publicTranscript, data.public.nextContractStateEncoded]).join(
      " ",
    );
    for (const secret of [BANK_A, CLAIM_SECRET_A, pureCircuits.auditTag(BANK_A), memberLeafOf(BANK_A)])
      expect(publicBytes).not.toContain(toHex(secret));
    // What is public is there: the key and the two commitments.
    expect(publicBytes).toContain(toHex(KEY));
    expect(publicBytes).toContain(toHex(pureCircuits.ownerCommitment(CLAIM_SECRET_A)));
    expect(publicBytes).toContain(toHex(pureCircuits.auditCommitment(pureCircuits.auditTag(BANK_A), KEY)));
    // The witness outputs are in the part Midnight.js marks private, which goes to the proof server.
    const privateBytes = bytesIn(data.private.privateTranscriptOutputs).join(" ");
    expect(privateBytes).toContain(toHex(BANK_A));
    expect(privateBytes).toContain(toHex(CLAIM_SECRET_A));
  });

  it("builds registerClaim for the member at the second leaf, releaseClaim and addMember", async () => {
    await expect(
      build(empty, bank(BANK_B, CLAIM_SECRET_B), {
        circuitId: "registerClaim",
        args: [KEY, now, now + WEEK],
      }),
    ).resolves.toBeDefined();
    await expect(
      build(
        claimed,
        { claimSecrets: { [toHex(KEY)]: CLAIM_SECRET_A } },
        { circuitId: "releaseClaim", args: [KEY] },
      ),
    ).resolves.toBeDefined();
    await expect(
      build(
        empty,
        { adminSecret: ADMIN_SECRET, claimSecrets: {} },
        { circuitId: "addMember", args: [memberLeafOf(OUTSIDER)] },
      ),
    ).resolves.toBeDefined();
  });

  it("builds renewClaim with the claim secret alone, and removeMember with the admin secret", async () => {
    const data = await build(
      claimed,
      { claimSecrets: { [toHex(KEY)]: CLAIM_SECRET_A } },
      { circuitId: "renewClaim", args: [KEY, now + 2n * WEEK] },
    );
    expect(data.private.unprovenTx).toBeDefined();
    const publicBytes = bytesIn([data.public.publicTranscript, data.public.nextContractStateEncoded]).join(
      " ",
    );
    expect(publicBytes).toContain(toHex(KEY));
    expect(publicBytes).not.toContain(toHex(CLAIM_SECRET_A));
    expect(bytesIn(data.private.privateTranscriptOutputs).join(" ")).toContain(toHex(CLAIM_SECRET_A));

    const removal = await build(
      empty,
      { adminSecret: ADMIN_SECRET, claimSecrets: {} },
      { circuitId: "removeMember", args: [1n] },
    );
    expect(removal.private.unprovenTx).toBeDefined();
    expect(
      bytesIn([removal.public.publicTranscript, removal.public.nextContractStateEncoded]).join(" "),
    ).not.toContain(toHex(ADMIN_SECRET));
  });

  describe("a refusal, as Midnight.js raises it, becomes the typed error", () => {
    it("the refusals of renewClaim", async () => {
      const renew = (as: RegistryPrivateState, newExpiresAt: bigint, simulator = claimed) =>
        refused(build(simulator, as, { circuitId: "renewClaim", args: [KEY, newExpiresAt] }));
      const owner = { claimSecrets: { [toHex(KEY)]: CLAIM_SECRET_A } };
      expect(await renew({ claimSecrets: { [toHex(KEY)]: CLAIM_SECRET_B } }, now + 2n * WEEK)).toBeInstanceOf(
        NotClaimOwner,
      );
      expect(await renew(owner, now + WEEK)).toMatchObject({ code: "expiry_not_later" });
      expect(await renew(owner, now + MAX_CLAIM_LIFE + 60n)).toBeInstanceOf(ExpiryBeyondCap);
      expect(await renew(owner, now + 2n * WEEK, empty)).toBeInstanceOf(ClaimNotFound);

      // A claim whose expiry passed a minute ago, on a ledger of its own.
      const lapsed = await FinancingRegistrySimulator.deploy({
        admin: { adminSecret: ADMIN_SECRET, claimSecrets: {} },
        parties: { "bank-a": bank(BANK_A, CLAIM_SECRET_A) },
        life: MAX_CLAIM_LIFE,
        blockTime: now - WEEK,
      });
      await lapsed.addMember(memberLeafOf(BANK_A));
      await lapsed.as("bank-a").registerClaim(KEY, now - WEEK, now - 60n);
      expect(await renew(owner, now + WEEK, lapsed)).toBeInstanceOf(ClaimExpired);
    });

    it("not_admin and the index bound for removeMember", async () => {
      const remove = (adminSecret: Uint8Array, index: bigint) =>
        refused(
          build(empty, { adminSecret, claimSecrets: {} }, { circuitId: "removeMember", args: [index] }),
        );
      expect(await remove(filled(0xee), 0n)).toMatchObject({ code: "not_admin" });
      expect(await remove(ADMIN_SECRET, 1024n)).toMatchObject({ code: "member_index_out_of_range" });
    });

    it("ClaimExists for a key with a live claim", async () => {
      const error = await refused(
        build(claimed, bank(BANK_B, CLAIM_SECRET_B), {
          circuitId: "registerClaim",
          args: [KEY, now, now + WEEK],
        }),
      );
      expect(error).toBeInstanceOf(ClaimExists);
      // Midnight.js wraps the assertion; the chain is kept as text.
      expect(error.causes[0]).toMatchObject({
        name: "ContractExecutionError",
        code: "MIDNIGHT_JS_P_CONTRACT_EXECUTION_FAILED",
        message: "failed assert: Shipment already has an active claim",
      });
    });

    it("NotAMember when the witness finds no path for the caller's leaf", async () => {
      const error = await refused(
        build(empty, bank(OUTSIDER, CLAIM_SECRET_A), {
          circuitId: "registerClaim",
          args: [KEY, now, now + WEEK],
        }),
      );
      expect(error).toBeInstanceOf(NotAMember);
    });

    it("the time and cap refusals of registerClaim", async () => {
      const as = bank(BANK_A, CLAIM_SECRET_A, OTHER_KEY);
      const register = (registeredAt: bigint, expiresAt: bigint) =>
        refused(build(empty, as, { circuitId: "registerClaim", args: [OTHER_KEY, registeredAt, expiresAt] }));
      expect(await register(now - 2n * 3_600n, now + WEEK)).toBeInstanceOf(StaleRegisteredAt);
      expect(await register(now + 3_600n, now + WEEK)).toMatchObject({ code: "registered_at_in_future" });
      expect(await register(now, now - 60n)).toMatchObject({ code: "expiry_not_in_future" });
      expect(await register(now, now + MAX_CLAIM_LIFE + 60n)).toBeInstanceOf(ExpiryBeyondCap);
    });

    it("the refusals of releaseClaim", async () => {
      expect(
        await refused(
          build(
            claimed,
            { claimSecrets: { [toHex(KEY)]: CLAIM_SECRET_B } },
            { circuitId: "releaseClaim", args: [KEY] },
          ),
        ),
      ).toBeInstanceOf(NotClaimOwner);
      expect(
        await refused(
          build(
            empty,
            { claimSecrets: { [toHex(KEY)]: CLAIM_SECRET_A } },
            { circuitId: "releaseClaim", args: [KEY] },
          ),
        ),
      ).toBeInstanceOf(ClaimNotFound);
      expect(
        await refused(build(claimed, { claimSecrets: {} }, { circuitId: "releaseClaim", args: [KEY] })),
      ).toMatchObject({ code: "claim_secret_missing" });
    });

    it("not_admin for addMember with another admin secret", async () => {
      const error = await refused(
        build(
          empty,
          { adminSecret: filled(0xee), claimSecrets: {} },
          { circuitId: "addMember", args: [filled(5)] },
        ),
      );
      expect(error).toBeInstanceOf(RegistryRefusal);
      expect(error.code).toBe("not_admin");
    });

    it("and carries no secret of the call", async () => {
      const error = await refused(
        build(claimed, bank(BANK_B, CLAIM_SECRET_B), {
          circuitId: "registerClaim",
          args: [KEY, now, now + WEEK],
        }),
        [BANK_B, CLAIM_SECRET_B],
      );
      const text = `${JSON.stringify(error.causes)} ${error.message} ${String(error.stack)}`.toLowerCase();
      for (const secret of [BANK_B, CLAIM_SECRET_B]) expect(text).not.toContain(toHex(secret));
    });
  });
});
