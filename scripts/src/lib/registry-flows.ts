import {
  createRegistryPrivateState,
  pureCircuits,
  registryErrorCode,
  toBlockTime,
  toHex,
  type Ledger,
  type RegistryErrorCode,
  type RegistryPrivateState,
} from "@clearshade/financing-registry";

/*
 * What `pnpm deploy:midnight` and `pnpm midnight:smoke` do (#12, steps 8 and 9), written against
 * an interface. The scripts pass a chain backed by Midnight.js (lib/midnight-registry.ts); the
 * tests pass one backed by the contract simulator, so the steps and their refusals are checked
 * without a network.
 *
 * Nothing here prints a secret, a claim secret or a shipment key.
 */

export type TxInfo = { txId: string; blockHeight: number };

export type RegistryCall =
  | { circuit: "addMember"; leaf: Uint8Array }
  | { circuit: "registerClaim"; key: Uint8Array; registeredAt: bigint; expiresAt: bigint }
  | { circuit: "releaseClaim"; key: Uint8Array };

/** One deployed (or deployable) financing_registry, as a script sees it. */
export interface RegistryChain {
  /** Deploys the contract; the admin secret in `admin` becomes `admin_commitment`. */
  deploy(admin: RegistryPrivateState, life: bigint): Promise<TxInfo & { contractAddress: string }>;
  /** Submits one circuit call as the party whose private state is `as`, and waits for it. */
  call(contractAddress: string, as: RegistryPrivateState, call: RegistryCall): Promise<TxInfo>;
  /** The public ledger from the indexer. No transaction. `null`: no contract at that address. */
  readLedger(contractAddress: string): Promise<Ledger | null>;
  /** The latest block's time as the indexer reports it: MILLISECONDS since the epoch. */
  latestBlockTimestamp(): Promise<number>;
}

export type Log = (line: string) => void;

/** Only the local network here. Preview is deployed by #27; nothing else is a test network. */
export function parseRegistryNetwork(value: string | undefined): "undeployed" {
  if (value === undefined || value === "undeployed") return "undeployed";
  if (value === "preview")
    throw new Error(
      '--network preview is not available yet: the Preview deployment is #27. Use "undeployed".',
    );
  throw new Error(`--network must be "undeployed" (the local network; test networks only), not "${value}"`);
}

type Waiting = { attempts?: number; delayMs?: number; sleep?: (ms: number) => Promise<void> };

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Reads the ledger until `accept` holds: the indexer can be a block behind a finished call. */
async function ledgerWhen(
  chain: RegistryChain,
  contractAddress: string,
  accept: (ledger: Ledger) => boolean,
  what: string,
  { attempts = 30, delayMs = 2_000, sleep = defaultSleep }: Waiting = {},
): Promise<Ledger> {
  for (let attempt = 1; ; attempt += 1) {
    const ledger = await chain.readLedger(contractAddress);
    if (ledger !== null && accept(ledger)) return ledger;
    if (attempt >= attempts)
      throw new Error(
        ledger === null
          ? `the indexer has no contract at ${contractAddress}`
          : `the indexer does not show ${what} after ${attempts} reads`,
      );
    await sleep(delayMs);
  }
}

const sameBytes = (a: Uint8Array, b: Uint8Array) => toHex(a) === toHex(b);

/** The leaf a bank hands to the consortium: memberLeaf(auditTag(member secret)). */
export const leafOf = (memberSecret: Uint8Array) =>
  pureCircuits.memberLeaf(pureCircuits.auditTag(memberSecret));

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
   * and only missing leaves are added; if not (the local chain was reset), a new one is deployed.
   */
  existing?: { contractAddress: string; deployTx: string; deployBlock: number };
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
  added: { party: string; txId: string }[];
};

/**
 * Deploys the registry (or keeps the one already there), checks what the indexer shows against
 * what was asked for, and adds each member's leaf. A leaf already in the tree is skipped: the
 * contract keeps no duplicate set, so the script is what prevents duplicates.
 */
export async function deployRegistry(
  chain: RegistryChain,
  input: DeployInput,
  log: Log,
): Promise<DeployResult> {
  const leaves = input.members.map(({ party, memberSecret }) => ({ party, leaf: leafOf(memberSecret) }));
  if (new Set(leaves.map(({ leaf }) => toHex(leaf))).size !== leaves.length)
    throw new Error("two parties have the same member secret: each bank needs its own");

  const admin = createRegistryPrivateState({ adminSecret: input.adminSecret });
  const kept =
    input.existing !== undefined && (await chain.readLedger(input.existing.contractAddress)) !== null
      ? input.existing
      : undefined;
  let at: { contractAddress: string; deployTx: string; deployBlock: number };
  if (kept) {
    at = kept;
    log(`kept       ${kept.contractAddress}  (deployed by an earlier run)`);
  } else {
    const deployed = await chain.deploy(admin, input.life);
    at = {
      contractAddress: deployed.contractAddress,
      deployTx: deployed.txId,
      deployBlock: deployed.blockHeight,
    };
    log(`deployed   ${at.contractAddress}  tx ${at.deployTx}  block ${at.deployBlock}`);
  }

  let ledger = await ledgerWhen(chain, at.contractAddress, () => true, "the contract", input.waiting);
  // Checked before any member is added: with another admin secret every addMember would fail,
  // and another cap would silently change how long a claim can block a shipment.
  if (!sameBytes(ledger.admin_commitment, pureCircuits.adminKey(input.adminSecret)))
    throw new Error(
      `the admin_commitment of ${at.contractAddress} is not the commitment of this admin secret`,
    );
  if (ledger.max_claim_life !== input.life)
    throw new Error(
      `the max_claim_life of ${at.contractAddress} is ${ledger.max_claim_life}, not ${input.life}`,
    );

  const added: DeployResult["added"] = [];
  for (const { party, leaf } of leaves) {
    if (ledger.members.findPathForLeaf(leaf) !== undefined) {
      log(`member     ${party}: already in the tree, skipped`);
      continue;
    }
    const tx = await chain.call(at.contractAddress, admin, { circuit: "addMember", leaf });
    ledger = await ledgerWhen(
      chain,
      at.contractAddress,
      (current) => current.members.findPathForLeaf(leaf) !== undefined,
      `${party}'s leaf`,
      input.waiting,
    );
    added.push({ party, txId: tx.txId });
    log(`member     ${party}: added  tx ${tx.txId}  block ${tx.blockHeight}`);
  }

  return {
    ...at,
    deployed: kept === undefined,
    maxClaimLife: ledger.max_claim_life,
    memberCount: Number(ledger.members.firstFree()),
    added,
  };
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
async function refusal(call: Promise<TxInfo>, whenAccepted: string): Promise<RegistryErrorCode> {
  let accepted: TxInfo;
  try {
    accepted = await call;
  } catch (error) {
    const code = registryErrorCode(error);
    // Anything but a refusal by the contract (no proof server, no DUST, a bug) is passed on.
    if (code === undefined) throw error;
    return code;
  }
  throw new Error(`${whenAccepted} (tx ${accepted.txId})`);
}

/**
 * bank-a registers a claim, the indexer shows it, bank-b's registration on the same key is
 * refused, bank-a releases it, the indexer shows it gone. The first step also settles the unit
 * of block time on a network (DESIGN §17): the indexer's latest block time is accepted as
 * `registered_at` in seconds and refused as "in the future" in milliseconds.
 *
 * Throws on the first step that does not go as it must. A claim this run registered is
 * released before the error is passed on, so a failed run does not leave the key taken.
 */
export async function smokeRegistry(
  chain: RegistryChain,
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
  const stateOf = (memberSecret: Uint8Array, claimSecret: Uint8Array) =>
    createRegistryPrivateState({ memberSecret, claimSecrets: { [toHex(key)]: claimSecret } });
  const bankA = stateOf(input.bankA, input.claimSecretA);
  const bankB = stateOf(input.bankB, input.claimSecretB);

  const start = await ledgerWhen(chain, contractAddress, () => true, "the contract", waiting);
  for (const [party, secret] of [
    ["bank-a", input.bankA],
    ["bank-b", input.bankB],
  ] as const)
    if (start.members.findPathForLeaf(leafOf(secret)) === undefined)
      throw new Error(`${party} is not a member of ${contractAddress}: run the deploy first`);
  if (start.claims.member(key)) throw new Error("the test key already has a claim: run again for a new key");

  let registered = false;
  try {
    // The unit of block time. The indexer reports milliseconds; the circuit compares seconds.
    const timestamp = await chain.latestBlockTimestamp();
    const asMilliseconds = BigInt(Math.floor(timestamp));
    // Only registered_at decides this call: the expiry is valid in either unit.
    const inMilliseconds = chain.call(contractAddress, bankA, {
      circuit: "registerClaim",
      key,
      registeredAt: asMilliseconds,
      expiresAt: asMilliseconds + life,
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

    const registeredAt = toBlockTime(timestamp);
    const expiresAt = registeredAt + life;
    const register = await chain.call(contractAddress, bankA, {
      circuit: "registerClaim",
      key,
      registeredAt,
      expiresAt,
    });
    registered = true;
    done("register", `bank-a registered a claim  tx ${register.txId}  block ${register.blockHeight}`);

    const shown = await ledgerWhen(chain, contractAddress, (l) => l.claims.member(key), "the claim", waiting);
    const claim = shown.claims.lookup(key);
    if (
      !sameBytes(claim.owner_commitment, pureCircuits.ownerCommitment(input.claimSecretA)) ||
      !sameBytes(
        claim.audit_commitment,
        pureCircuits.auditCommitment(pureCircuits.auditTag(input.bankA), key),
      ) ||
      claim.registered_at !== registeredAt ||
      claim.expires_at !== expiresAt
    )
      throw new Error("the claim the indexer shows is not the claim bank-a registered");
    done("indexer", `shows the claim (registered_at ${claim.registered_at}, expires_at ${claim.expires_at})`);

    const second = toBlockTime(await chain.latestBlockTimestamp());
    const refused = await refusal(
      chain.call(contractAddress, bankB, {
        circuit: "registerClaim",
        key,
        registeredAt: second,
        expiresAt: second + life,
      }),
      "bank-b's registration on the same key was NOT refused",
    );
    if (refused !== "already_financed")
      throw new Error(`bank-b was refused as ${refused}, not as already_financed`);
    done("refusal", "bank-b refused on the same key (already_financed)");

    const release = await chain.call(contractAddress, bankA, { circuit: "releaseClaim", key });
    registered = false;
    done("release", `bank-a released the claim  tx ${release.txId}  block ${release.blockHeight}`);

    await ledgerWhen(chain, contractAddress, (l) => !l.claims.member(key), "the key as free", waiting);
    done("indexer", "shows the key free again");
    return steps;
  } catch (error) {
    if (registered) {
      // Whoever holds the claim now, bank-a's secret or bank-b's opens it; try both, quietly.
      for (const holder of [bankA, bankB]) {
        const released = await chain.call(contractAddress, holder, { circuit: "releaseClaim", key }).then(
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
