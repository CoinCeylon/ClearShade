import { pureCircuits, toHex } from "@clearshade/financing-registry";
import {
  createClaimsReader,
  MidnightError,
  RegistryRefusal,
  type ClaimsReader,
  type RegistryErrorCode,
  type RegistrySnapshot,
} from "@clearshade/midnight";
import {
  claimOwnedBy,
  deployRegistry as deployContract,
  joinRegistry,
  memberLeafOf,
  type FinancingRegistryClient,
  type MidnightTx,
  type RegistryDeps,
} from "@clearshade/midnight/registry";

import {
  AUDIT_TAGS_FILE,
  membersFile,
  recordMembers,
  recordProblems,
  type RecordsNetwork,
  type RecordsPlace,
} from "./consortium-records.js";

/*
 * What `pnpm deploy:midnight`, `pnpm midnight:smoke` and `pnpm midnight:warm` do (#12 steps 8
 * and 9, #29), written on the registry client and the claims reader of @clearshade/midnight.
 * The scripts pass dependencies backed by Midnight.js (lib/midnight-session.ts); the tests pass
 * the simulated registry of `@clearshade/midnight/testing`, so the steps and their refusals are
 * checked without a network.
 *
 * Nothing here prints a secret, a claim secret, a leaf or a shipment key.
 */

export type Log = (line: string) => void;

/** The local network (the default) or Preview (#27). Nothing else is a test network. */
export function parseRegistryNetwork(value: string | undefined): RecordsNetwork {
  if (value === undefined || value === "undeployed") return "undeployed";
  if (value === "preview") return "preview";
  throw new Error(
    `--network must be "undeployed" (the local network) or "preview" (test networks only), not "${value}"`,
  );
}

/**
 * The member banks a deployment onboards, in the order of their leaves. The local network keeps
 * the two banks of #12, which its smoke run uses; Preview has the three of the demo (#27).
 */
export const membersOf = (network: RecordsNetwork): readonly ("bank-a" | "bank-b" | "bank-c")[] =>
  network === "preview" ? ["bank-a", "bank-b", "bank-c"] : ["bank-a", "bank-b"];

type Waiting = { attempts?: number; delayMs?: number; sleep?: (ms: number) => Promise<void> };

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Reads until `accept` holds: the indexer can be a block behind a transaction that is final. */
async function when<T>(
  read: () => Promise<T>,
  accept: (value: T) => boolean,
  what: string,
  { attempts = 30, delayMs = 2_000, sleep = defaultSleep }: Waiting = {},
): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    const value = await read();
    if (accept(value)) return value;
    if (attempt >= attempts) throw new Error(`the indexer does not show ${what} after ${attempts} reads`);
    await sleep(delayMs);
  }
}

const sameBytes = (a: Uint8Array, b: Uint8Array) => toHex(a) === toHex(b);

/** "tx <id> block <n>", with the explorer link where the network has one. */
const txLine = (tx: MidnightTx) =>
  `tx ${tx.txId}  block ${tx.blockHeight}${tx.explorerUrl ? `  ${tx.explorerUrl}` : ""}`;

/* ------------------------------------------------------------------------------------------ */
/* Deploy                                                                                     */
/* ------------------------------------------------------------------------------------------ */

export type DeployInput = {
  adminSecret: Uint8Array;
  /** The member banks to onboard, in order. */
  members: readonly { party: string; memberSecret: Uint8Array }[];
  /** The lifetime cap, in block-time units (seconds). */
  life: bigint;
  /**
   * A deployment recorded by an earlier run. If the indexer still has that contract, it is kept
   * and only missing leaves are added. If not, `ifGone` decides.
   */
  existing?: { contractAddress: string; deployTx: string; deployBlock: number };
  /**
   * What to do when the indexer does not have the recorded contract. "deploy" (the default)
   * deploys a new one: right for the local network, whose chain starts again on every reset.
   * "stop" fails without sending anything: right for Preview, where the contract cannot be
   * gone, so the indexer is at fault, and a second deployment would strand every bank and
   * every claim on the first.
   */
  ifGone?: "deploy" | "stop";
  /**
   * Told where a new contract is as soon as its deployment is final, before any member is
   * added. The caller records the address then: a run that fails later must find the contract
   * again and never deploy a second one.
   */
  onDeployed?: (at: { contractAddress: string; deployTx: string; deployBlock: number }) => void;
  waiting?: Waiting;
};

export type DeployResult = {
  contractAddress: string;
  deployTx: string;
  deployBlock: number;
  /** False when the contract of an earlier run was kept. */
  deployed: boolean;
  maxClaimLife: bigint;
  memberCount: number;
  /** The leaves this run added, with their place in the member tree. */
  added: { party: string; txId: string; index: bigint }[];
  /** Where every member asked for sits in the tree, added by this run or there before it. */
  members: { party: string; index: number }[];
};

/**
 * Deploys the registry (or keeps the one already there), checks what the indexer shows against
 * what was asked for, and adds each member's leaf. A leaf already in the tree is skipped: the
 * contract keeps no duplicate set, so the script is what prevents duplicates.
 */
export async function deployRegistry(
  deps: RegistryDeps,
  input: DeployInput,
  log: Log,
): Promise<DeployResult> {
  const leaves = input.members.map(({ party, memberSecret }) => ({
    party,
    leaf: memberLeafOf(memberSecret),
  }));
  if (new Set(leaves.map(({ leaf }) => toHex(leaf))).size !== leaves.length)
    throw new Error("two parties have the same member secret: each bank needs its own");

  const kept =
    input.existing !== undefined && (await deps.source.snapshot(input.existing.contractAddress)) !== null
      ? input.existing
      : undefined;
  if (input.existing !== undefined && kept === undefined && input.ifGone === "stop")
    throw new Error(
      `the indexer has no contract at the recorded address ${input.existing.contractAddress}, so nothing was sent. ` +
        `Run this again when the indexer answers. A new deployment is a new registry: every bank is onboarded ` +
        `again and every claim on the old one is lost to it, so it is never made on its own.`,
    );
  let at: { contractAddress: string; deployTx: string; deployBlock: number };
  let admin: FinancingRegistryClient;
  if (kept) {
    at = kept;
    admin = await joinRegistry(deps, kept.contractAddress, { adminSecret: input.adminSecret });
    log(`kept       ${kept.contractAddress}  (deployed by an earlier run)`);
  } else {
    const { client, deployTx } = await deployContract(deps, {
      maxClaimLife: input.life,
      adminSecret: input.adminSecret,
    });
    admin = client;
    at = {
      contractAddress: client.address,
      deployTx: deployTx.txId,
      deployBlock: Number(deployTx.blockHeight),
    };
    log(`deployed   ${at.contractAddress}  ${txLine(deployTx)}`);
    input.onDeployed?.(at);
  }

  const snapshot = await when(
    () => deps.source.snapshot(at.contractAddress),
    (found): found is RegistrySnapshot => found !== null,
    `a contract at ${at.contractAddress}`,
    input.waiting,
  );
  if (snapshot === null) throw new Error(`the indexer has no contract at ${at.contractAddress}`);
  // Checked before any member is added: with another admin secret every addMember would fail,
  // and another cap would silently change how long a claim can block a shipment.
  if (!sameBytes(snapshot.adminCommitment, pureCircuits.adminKey(input.adminSecret)))
    throw new Error(
      `the admin_commitment of ${at.contractAddress} is not the commitment of this admin secret`,
    );
  if (snapshot.maxClaimLife !== input.life)
    throw new Error(
      `the max_claim_life of ${at.contractAddress} is ${snapshot.maxClaimLife}, not ${input.life}`,
    );

  const reader = createClaimsReader(deps.source, at.contractAddress);
  const added: DeployResult["added"] = [];
  const members: DeployResult["members"] = [];
  for (const { party, leaf } of leaves) {
    // `findPathForLeaf` on the current ledger, behind the reader: a leaf that is there is not added again.
    const already = await reader.memberIndex(leaf);
    if (already !== null) {
      members.push({ party, index: Number(already) });
      log(`member     ${party}: already in the tree, skipped`);
      continue;
    }
    const tx = await admin.addMember(leaf);
    added.push({ party, txId: tx.txId, index: tx.index });
    members.push({ party, index: Number(tx.index) });
    log(`member     ${party}: added  ${txLine(tx)}`);
  }

  const { maxClaimLife, memberCount } = await reader.readRegistry();
  return {
    ...at,
    deployed: kept === undefined,
    maxClaimLife,
    memberCount: Number(memberCount),
    added,
    members,
  };
}

/**
 * `deployRegistry`, with the consortium's records kept beside it (#27, items 3 and 4): each
 * member's audit tag, and its leaf and index in this deployment's member tree, in files git
 * ignores (lib/consortium-records.ts). The records are checked against the member secrets
 * before anything is sent, and written after the ledger shows where each leaf sits. Run again,
 * nothing is sent and no file changes. The lines name parties and files, never a tag or a leaf.
 */
export async function deployAndRecord(
  deps: RegistryDeps,
  input: DeployInput & { place: RecordsPlace; network: RecordsNetwork },
  log: Log,
): Promise<DeployResult> {
  const facts = input.members.map(({ party, memberSecret }) => {
    const auditTag = pureCircuits.auditTag(memberSecret);
    return { party, auditTag, leaf: pureCircuits.memberLeaf(auditTag) };
  });
  const problems = recordProblems(input.place.root, input.network, facts);
  if (problems.length > 0)
    throw new Error(
      [
        "the consortium's records do not match the member secrets, so nothing was sent:",
        ...problems.map((problem) => `  ${problem}`),
        "A member secret that was replaced is another member: look at the files yourself.",
      ].join("\n"),
    );

  const result = await deployRegistry(deps, input, log);
  const changed = recordMembers(
    input.place,
    input.network,
    facts.map((fact) => {
      const member = result.members.find(({ party }) => party === fact.party);
      if (member === undefined) throw new Error(`the deployment did not say where ${fact.party} sits`);
      return { ...fact, index: member.index };
    }),
  );
  log(
    changed.tags.length + changed.indexes.length === 0
      ? `records    unchanged  ${AUDIT_TAGS_FILE}, ${membersFile(input.network)}`
      : `records    ${changed.tags.length} audit tag(s) in ${AUDIT_TAGS_FILE}, ` +
          `${changed.indexes.length} member index(es) in ${membersFile(input.network)}`,
  );
  return result;
}

/* ------------------------------------------------------------------------------------------ */
/* Smoke: register, refusal, release                                                          */
/* ------------------------------------------------------------------------------------------ */

export type SmokeInput = {
  bankA: Uint8Array;
  bankB: Uint8Array;
  /** A fresh random key for this run. Not a real shipment key; still never printed. */
  key: Uint8Array;
  claimSecretA: Uint8Array;
  claimSecretB: Uint8Array;
  /** How long the test claim lives, in seconds. It is released at the end of the run. */
  life?: bigint;
  waiting?: Waiting;
};

export type SmokeStep = { step: string; detail: string };

/** Runs `call` and returns the contract's refusal code; throws if the call went through. */
async function refusal(call: Promise<MidnightTx>, whenAccepted: string): Promise<RegistryErrorCode> {
  let accepted: MidnightTx;
  try {
    accepted = await call;
  } catch (error) {
    // Anything but a refusal by the contract (no proof server, no DUST, a bug) is passed on.
    if (!(error instanceof RegistryRefusal)) throw error;
    return error.code;
  }
  throw new Error(`${whenAccepted} (tx ${accepted.txId})`);
}

/**
 * bank-a registers a claim, the indexer shows it, bank-b's registration on the same key is
 * refused, bank-a releases it, the indexer shows it gone. The first step also settles the unit
 * of block time on a network (DESIGN §17): the latest block time is accepted as `registered_at`
 * in seconds and refused as "in the future" in milliseconds.
 *
 * Throws on the first step that does not go as it must. A claim this run registered is
 * released before the error is passed on, so a failed run does not leave the key taken.
 */
export async function smokeRegistry(
  deps: RegistryDeps,
  contractAddress: string,
  input: SmokeInput,
  log: Log,
): Promise<SmokeStep[]> {
  const steps: SmokeStep[] = [];
  const done = (step: string, detail: string) => {
    steps.push({ step, detail });
    log(`${step.padEnd(10)} ${detail}`);
  };
  const { key, waiting } = input;
  const life = input.life ?? 7n * 24n * 3_600n;

  const reader = createClaimsReader(deps.source, contractAddress);
  for (const [party, secret] of [
    ["bank-a", input.bankA],
    ["bank-b", input.bankB],
  ] as const)
    if ((await reader.memberIndex(memberLeafOf(secret))) === null)
      throw new Error(`${party} is not a member of ${contractAddress}: run the deploy first`);
  if ((await reader.readClaim(key)) !== null)
    throw new Error("the test key already has a claim: run again for a new key");
  const bankA = await joinRegistry(deps, contractAddress, { memberSecret: input.bankA });
  const bankB = await joinRegistry(deps, contractAddress, { memberSecret: input.bankB });

  let registered = false;
  try {
    // The unit of block time. The same instant as a number of milliseconds is a thousand times
    // larger: a contract that compares seconds must refuse it as "in the future".
    const now = await reader.latestBlockTime();
    const inMilliseconds = bankA.registerClaim({
      key,
      registeredAt: now * 1_000n,
      // Valid in either unit, so that only registered_at decides this call.
      expiresAt: now * 1_000n + life,
      claimSecret: input.claimSecretA,
    });
    // If this call goes through, the claim exists and must be released below.
    const unit = await refusal(
      inMilliseconds.then((tx) => {
        registered = true;
        return tx;
      }),
      "block time is NOT in seconds: a registered_at in milliseconds was accepted",
    );
    if (unit !== "registered_at_in_future")
      throw new Error(
        `a registered_at in milliseconds was refused as ${unit}, not as registered_at_in_future`,
      );
    done("unit", "registered_at in milliseconds refused (registered_at_in_future): block time is in seconds");

    const registeredAt = now;
    const expiresAt = registeredAt + life;
    const register = await bankA.registerClaim({
      key,
      registeredAt,
      expiresAt,
      claimSecret: input.claimSecretA,
    });
    registered = true;
    done("register", `bank-a registered a claim  ${txLine(register)}`);

    const claim = await when(
      () => reader.readClaim(key),
      (found) => found !== null,
      "the claim",
      waiting,
    );
    if (
      claim === null ||
      !claimOwnedBy(claim, input.claimSecretA) ||
      !sameBytes(
        claim.auditCommitment,
        pureCircuits.auditCommitment(pureCircuits.auditTag(input.bankA), key),
      ) ||
      claim.registeredAt !== registeredAt ||
      claim.expiresAt !== expiresAt
    )
      throw new Error("the claim the indexer shows is not the claim bank-a registered");
    done("indexer", `shows the claim (registered_at ${claim.registeredAt}, expires_at ${claim.expiresAt})`);

    const second = await reader.latestBlockTime();
    const refused = await refusal(
      bankB.registerClaim({
        key,
        registeredAt: second,
        expiresAt: second + life,
        claimSecret: input.claimSecretB,
      }),
      "bank-b's registration on the same key was NOT refused",
    );
    if (refused !== "already_financed")
      throw new Error(`bank-b was refused as ${refused}, not as already_financed`);
    done("refusal", "bank-b refused on the same key (already_financed)");

    const release = await bankA.releaseClaim({ key, claimSecret: input.claimSecretA });
    registered = false;
    done("release", `bank-a released the claim  ${txLine(release)}`);

    await when(
      () => reader.readClaim(key),
      (found) => found === null,
      "the key as free",
      waiting,
    );
    done("indexer", "shows the key free again");
    return steps;
  } catch (error) {
    if (registered) {
      // Whoever holds the claim now, bank-a's secret or bank-b's opens it; try both, quietly.
      for (const claimSecret of [input.claimSecretA, input.claimSecretB]) {
        const released = await bankA.releaseClaim({ key, claimSecret }).then(
          () => true,
          () => false,
        );
        if (released) {
          log("cleanup    released the test claim after the failure");
          break;
        }
      }
    }
    throw error;
  }
}

/* ------------------------------------------------------------------------------------------ */
/* Warm-up                                                                                    */
/* ------------------------------------------------------------------------------------------ */

/**
 * Registers a claim on a random key and releases it at once, so that the proof server has
 * loaded the prover keys of both circuits before the demo: its first proof after a start is
 * slow. Returns how long each call took.
 */
export async function warmRegistry(
  bank: FinancingRegistryClient,
  reader: ClaimsReader,
  input: { key: Uint8Array; claimSecret: Uint8Array; clock?: () => number },
  log: Log,
): Promise<{ registerMs: number; releaseMs: number }> {
  const clock = input.clock ?? Date.now;
  const { key, claimSecret } = input;
  if ((await reader.readClaim(key)) !== null)
    throw new Error("the warm-up key already has a claim: run again for a new key");

  const registeredAt = await reader.latestBlockTime();
  let started = clock();
  const register = await bank.registerClaim({
    key,
    registeredAt,
    expiresAt: registeredAt + 3_600n,
    claimSecret,
  });
  const registerMs = clock() - started;
  log(`register   ${registerMs} ms  ${txLine(register)}`);

  started = clock();
  let release: MidnightTx;
  try {
    release = await bank.releaseClaim({ key, claimSecret });
  } catch (error) {
    // The claim stays for at most an hour on a key nobody else uses.
    const why = error instanceof MidnightError ? error.code : "an unexpected error";
    throw new Error(
      `the warm-up claim was registered but not released (${why}); it expires within the hour`,
      { cause: error },
    );
  }
  const releaseMs = clock() - started;
  log(`release    ${releaseMs} ms  ${txLine(release)}`);
  return { registerMs, releaseMs };
}
