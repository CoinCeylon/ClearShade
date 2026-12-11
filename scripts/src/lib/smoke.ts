import {
  buildBuy,
  buildCancelListing,
  buildConfirmRelease,
  buildDepositBurn,
  buildDepositMint,
  buildEnforce,
  buildIssue,
  buildList,
  buildPledge,
  buildReleasePledge,
  buildSurrender,
  buildTransfer,
  ChainStateError,
  deployedContracts,
  DeploymentMismatchError,
  encodeTitleDatum,
  enterpriseKeyAddress,
  findRegistryUtxo,
  findTitleUtxo,
  isOutage,
  readKeyWitnesses,
  readTransaction,
  slotToPosixMs,
  TITLE_LOVELACE,
  toCbor,
  verifyDeployment,
  type Blueprint,
  type BuildContext,
  type BuiltDepositTx,
  type BuiltTx,
  type ChainProvider,
  type DeployedContracts,
  type Deployment,
  type SlotConfig,
} from "@clearshade/cardano";
import { core, type IEvaluator, type IListener, type ISubmitter, type UTxO } from "@meshsdk/core";

import { ada, isPureAda, lovelaceOf, txLink, waitForTx } from "./chain.js";
import { NETWORKS, type Network } from "./env.js";
import {
  FLOWS,
  progressTable,
  type Flow,
  type Progress,
  type ProgressStore,
  type RunRecord,
  type StepRecord,
} from "./smoke-progress.js";

/*
 * The smoke run of the Cardano builders (`pnpm cardano:smoke`, #25, #38, #26): whole life cycles
 * of a title, each step built by a builder of `@clearshade/cardano` and by nothing else, signed
 * by the parties the builder names, sent, waited for, and checked against the chain before the
 * next step is built from what it left.
 *
 * Everything that touches a network, a key or a file is passed in (`SmokeEnv`): the script gives
 * Mesh's provider, wallets opened from .keys/ and a file under .data/; the tests give a chain
 * in memory, test keys made from constants and a store in memory.
 */

/** The run refused to start, or to go on. Nothing was built or sent after the refusal. */
export class SmokeRefusal extends Error {
  override name = "SmokeRefusal";
}

// --- Parties ------------------------------------------------------------------------------------

export type PartyName = "carrier" | "feeSponsor" | "bank" | "exporter" | "lender" | "importer";

/**
 * Which test key stands for which party. Three parties are roles of their own. The importer is
 * the deployer's wallet as it is, because the importer pays for the Buy and so must be a wallet
 * that `pnpm cardano:send` can fund. The exporter and the lender never pay: they are the
 * deployer's mnemonic at account 1 and account 2, so no key is generated for them.
 */
export const PARTY_KEYS = {
  carrier: { role: "carrier", account: 0 },
  feeSponsor: { role: "fee-sponsor", account: 0 },
  bank: { role: "bank-c-member", account: 0 },
  importer: { role: "deployer", account: 0 },
  exporter: { role: "deployer", account: 1 },
  lender: { role: "deployer", account: 2 },
} as const satisfies Record<PartyName, { role: string; account: number }>;

export type SmokeParty = {
  /** The wallet's own address: where it is paid and what it pays from. */
  address: string;
  /** Its payment key hash. */
  keyHash: string;
  /** Adds this party's witness to a transaction and gives the transaction back. */
  signTx(tx: string): Promise<string>;
};

export type Parties = Record<PartyName, SmokeParty>;

export type SmokeEnv = {
  network: Network;
  contracts: DeployedContracts;
  /** Reads the chain and sends transactions. */
  provider: ChainProvider & ISubmitter;
  /** Says when a transaction is in a block. */
  listener: Pick<IListener, "onTxConfirmed">;
  slotConfig: SlotConfig;
  /** On a devnet, the node evaluates; on Preprod this is left out and Mesh runs the scripts here. */
  evaluator?: IEvaluator;
  parties: Parties;
  progress: ProgressStore;
  log: (line: string) => void;
  now: () => Date;
  sleep: (ms: number) => Promise<void>;
  /** How long to wait for a block. The default is `waitForTx`'s: ten minutes. */
  confirmTimeoutMs?: number;
  /** How long to wait until the chain reader shows what a confirmed transaction did (default 3 min). */
  settleTimeoutMs?: number;
  /** How often to look again while waiting (default 5 s). */
  pollMs?: number;
};

// --- The deployment and the registry --------------------------------------------------------------

/**
 * The deployed contracts of a network, or a refusal that says what is missing: a network that is
 * not a test network, a deployment file that no longer matches plutus.json, no title deployed.
 */
export function smokeContracts(input: {
  network: string;
  deployment: Deployment;
  blueprint: Blueprint;
}): DeployedContracts {
  const { network, deployment, blueprint } = input;
  if (!(NETWORKS as readonly string[]).includes(network))
    throw new SmokeRefusal(
      `the smoke run is for ${NETWORKS.join(" or ")} only (test networks), not for "${network}"`,
    );
  if (deployment.network !== network)
    throw new SmokeRefusal(`the deployment file is for ${deployment.network}, not ${network}`);
  try {
    verifyDeployment(blueprint, deployment);
  } catch (error) {
    if (!(error instanceof DeploymentMismatchError)) throw error;
    throw new SmokeRefusal(
      `${error.message}\nThe smoke run builds against what is deployed, and deployments/${network}.json is not what plutus.json gives.`,
    );
  }
  if (deployment.title === null)
    throw new SmokeRefusal(
      `the title validator is not deployed on ${network}: deployments/${network}.json records no title. ` +
        `Deploy it first with \`pnpm deploy:cardano --network ${network} --only title\` (#26).`,
    );
  return deployedContracts(blueprint, deployment);
}

/** Flows in which a bank of the registry signs: it mints tUSD-D, or it is the buyer's bank. */
const NEEDS_BANK: readonly Flow[] = ["sale", "bank-sale"];

/**
 * Checks the keys of this run against the registry datum on the chain, before anything is built:
 * the carrier must be one of its carriers, and the bank one of its banks when a flow needs one.
 */
export async function checkRegistry(env: SmokeEnv, flows: readonly Flow[]): Promise<void> {
  const { network, parties } = env;
  const { datum } = await findRegistryUtxo({ provider: env.provider, deployment: env.contracts });
  const update = `pnpm registry:update --network ${network} --datum <file.json> --admin admin-1 --admin admin-2`;
  const problems: string[] = [];
  if (!datum.carriers.some((carrier) => carrier.keyHash === parties.carrier.keyHash))
    problems.push(
      `the carrier key ${parties.carrier.keyHash} (.keys/${network}/carrier.json) is not a carrier of the registry on the chain, ` +
        `whose carriers are: ${datum.carriers.map((carrier) => `${carrier.keyHash} (${carrier.code})`).join(", ") || "none"}. ` +
        `Issue would be refused. Add it with \`${update}\`, where the file is the current datum with { "keyHash": "${parties.carrier.keyHash}", "code": "<its carrier code>" } added to carriers.`,
    );
  const banked = flows.filter((flow) => NEEDS_BANK.includes(flow));
  if (banked.length > 0 && !datum.banks.includes(parties.bank.keyHash))
    problems.push(
      `the bank key ${parties.bank.keyHash} (.keys/${network}/bank-c-member.json) is not a bank of the registry on the chain, ` +
        `whose banks are: ${datum.banks.join(", ") || "none"}. The flow${banked.length > 1 ? "s" : ""} ${banked.join(" and ")} need${banked.length > 1 ? "" : "s"} a registry bank to sign. ` +
        `Add it with \`${update}\`, where the file is the current datum with "${parties.bank.keyHash}" added to banks.`,
    );
  if (problems.length > 0)
    throw new SmokeRefusal(
      `${problems.join("\n")}\nNothing was built or sent, and no registry update was run.`,
    );
}

// --- The steps ------------------------------------------------------------------------------------

type Built = BuiltTx | BuiltDepositTx;
type Payer = "feeSponsor" | "importer";

type StepAt = {
  env: SmokeEnv;
  ctx: BuildContext;
  run: RunRecord;
  /** The chain's own time: the start of its tip slot, in POSIX milliseconds. */
  chainNow: bigint;
};

type StepDef = {
  name: string;
  paidBy: Payer;
  /** ADA the payer puts into outputs that are not its own change, beyond the fee. */
  locks: bigint;
  /** Minting and burning tUSD-D is refused unless the context says the service runs in demo mode. */
  demo?: true;
  /** Something to wait for before the step can be built. */
  before?: (at: Omit<StepAt, "ctx">) => Promise<void>;
  build: (at: StepAt) => Promise<Built>;
};

/*
 * Fictional values only: the made-up commitments and hashes the builders' tests use. No real
 * carrier, bill of lading, bank or payment is named anywhere in a smoke run.
 */
const BL_COMMITMENT = "b1".repeat(32);
const DOC_COMMITMENT = "d0".repeat(32);
const CLAIM_COMMITMENT = "c1".repeat(32);
const REPORT_HASH = "4e".repeat(32);
const TERMS_HASH = "74".repeat(32);
const PAYMENT_REF = "9a".repeat(32);
/** tUSD-D base units: the price of the atomic swap, and the lender's share of it. */
const PRICE = 500n;
const LENDER_AMOUNT = 300n;

const HOUR_MS = 3_600_000n;
/** A pledge no flow enforces is enforceable a week on; a listing expires six hours on. */
const PLEDGE_AHEAD_MS = 7n * 24n * HOUR_MS;
const LISTING_AHEAD_MS = 6n * HOUR_MS;
/** The enforce flow's pledge can be enforced this long after its Pledge is built. */
export const ENFORCE_AFTER_MS = 4n * 60_000n;

/** What a payer needs beyond its outputs for others: per transaction, far above the 0.3 tADA measured. */
const FEE_ALLOWANCE = 1_000_000n;
/** The ADA that travels with tUSD-D in one output (the protocol's minimum is lower). */
const TOKEN_OUTPUT = 2_000_000n;
/** What is left as change after the last step, so that no step runs the wallet dry. */
const SPARE = 2_000_000n;
/** The smallest ADA-only output a payer puts up as collateral. */
export const COLLATERAL = 5_000_000n;

const titleOf = (run: RunRecord): string => {
  if (run.titleId === null) throw new Error(`${run.flow}: no title is recorded yet: Issue comes first`);
  return run.titleId;
};

const issue: StepDef = {
  name: "Issue",
  paidBy: "feeSponsor",
  locks: TITLE_LOVELACE,
  build: ({ env, ctx }) =>
    buildIssue(ctx, {
      carrier: env.parties.carrier.keyHash,
      holder: env.parties.exporter.keyHash,
      blCommitment: BL_COMMITMENT,
      docCommitment: DOC_COMMITMENT,
    }),
};

const pledge = (aheadMs: bigint): StepDef => ({
  name: "Pledge",
  paidBy: "feeSponsor",
  locks: 0n,
  build: ({ env, ctx, run, chainNow }) =>
    buildPledge(ctx, {
      titleId: titleOf(run),
      pledge: {
        lender: env.parties.lender.keyHash,
        claimCommitment: CLAIM_COMMITMENT,
        reportHash: REPORT_HASH,
        enforceableAfter: chainNow + aheadMs,
      },
    }),
});

const releasePledge: StepDef = {
  name: "ReleasePledge",
  paidBy: "feeSponsor",
  locks: 0n,
  build: ({ ctx, run }) => buildReleasePledge(ctx, { titleId: titleOf(run) }),
};

const transfer: StepDef = {
  name: "Transfer",
  paidBy: "feeSponsor",
  locks: 0n,
  build: ({ env, ctx, run }) =>
    buildTransfer(ctx, { titleId: titleOf(run), newHolder: env.parties.importer.keyHash }),
};

const listSwap: StepDef = {
  name: "List",
  paidBy: "feeSponsor",
  locks: 0n,
  build: ({ env, ctx, run, chainNow }) =>
    buildList(ctx, {
      titleId: titleOf(run),
      terms: {
        buyer: env.parties.importer.keyHash,
        expiresAt: chainNow + LISTING_AHEAD_MS,
        settlement: { kind: "AtomicSwap", price: PRICE, lenderAmount: LENDER_AMOUNT },
      },
    }),
};

const listBank = (name: string): StepDef => ({
  name,
  paidBy: "feeSponsor",
  locks: 0n,
  build: ({ env, ctx, run, chainNow }) =>
    buildList(ctx, {
      titleId: titleOf(run),
      terms: {
        buyer: env.parties.importer.keyHash,
        expiresAt: chainNow + LISTING_AHEAD_MS,
        settlement: { kind: "BankConfirmed", buyerBank: env.parties.bank.keyHash, termsHash: TERMS_HASH },
      },
    }),
});

const cancelListing: StepDef = {
  name: "CancelListing",
  paidBy: "feeSponsor",
  locks: 0n,
  build: ({ ctx, run }) => buildCancelListing(ctx, { titleId: titleOf(run), by: "holder" }),
};

const confirmRelease: StepDef = {
  name: "ConfirmRelease",
  paidBy: "feeSponsor",
  locks: 0n,
  build: ({ ctx, run }) => buildConfirmRelease(ctx, { titleId: titleOf(run), paymentRef: PAYMENT_REF }),
};

const mint: StepDef = {
  name: "tUSD-D mint",
  paidBy: "feeSponsor",
  locks: TOKEN_OUTPUT,
  demo: true,
  build: ({ env, ctx }) =>
    buildDepositMint(ctx, {
      bank: env.parties.bank.keyHash,
      recipient: env.parties.importer.address,
      amount: PRICE,
    }),
};

const buy: StepDef = {
  name: "Buy",
  paidBy: "importer",
  // The lender's share and the seller's share, each in an output of its own.
  locks: 2n * TOKEN_OUTPUT,
  build: async ({ env, ctx, run }) =>
    buildBuy(ctx, {
      titleId: titleOf(run),
      payer: { address: env.parties.importer.address, ...(await fundsOf(env, "importer")) },
    }),
};

const burn: StepDef = {
  name: "tUSD-D burn",
  paidBy: "feeSponsor",
  locks: 0n,
  demo: true,
  build: async ({ env, ctx, run }) => {
    // The lender's share lies where the Buy of this run put it: at the lender's key, in tUSD-D.
    const bought = run.steps.find((step) => step.step === buy.name);
    if (!bought)
      throw new Error(`${run.flow}: the Buy of this run is not recorded, so there is nothing to burn`);
    const { policyId, assetName } = env.contracts.deposit;
    const held = await env.provider.fetchAddressUTxOs(
      enterpriseKeyAddress(env.parties.lender.keyHash),
      `${policyId}${assetName}`,
    );
    const share = held.find((utxo) => utxo.input.txHash === bought.txHash);
    if (!share)
      throw new Error(
        `${run.flow}: the lender's share of Buy ${bought.txHash} is not at the lender's address`,
      );
    return buildDepositBurn(ctx, { utxo: share.input });
  },
};

const enforce: StepDef = {
  name: "Enforce",
  paidBy: "feeSponsor",
  locks: 0n,
  before: async ({ env, run }) => {
    const reader = { provider: env.provider, deployment: env.contracts };
    const { status } = (await findTitleUtxo(reader, titleOf(run))).datum;
    if (status.kind !== "Pledged") return;
    const due = status.pledge.enforceableAfter;
    let said = false;
    for (;;) {
      const now = await chainTime(env);
      if (now >= due) return;
      if (!said)
        env.log(
          `  Enforce: the pledge can be enforced from ${new Date(Number(due)).toISOString()}; ` +
            `waiting about ${Math.ceil(Number(due - now) / 60_000)} minute(s) for the chain to get there`,
        );
      said = true;
      await env.sleep(env.pollMs ?? POLL_MS);
    }
  },
  build: ({ env, ctx, run }) =>
    buildEnforce(ctx, { titleId: titleOf(run), newHolder: env.parties.lender.keyHash }),
};

const surrender: StepDef = {
  name: "Surrender",
  paidBy: "feeSponsor",
  locks: 0n,
  build: ({ ctx, run }) => buildSurrender(ctx, { titleId: titleOf(run) }),
};

/** The steps of each flow. Every flow issues a title of its own first. */
const FLOW_STEPS: Record<Flow, readonly StepDef[]> = {
  issue: [issue],
  pledge: [issue, pledge(PLEDGE_AHEAD_MS), releasePledge, transfer],
  sale: [issue, pledge(PLEDGE_AHEAD_MS), listSwap, mint, buy, burn],
  "bank-sale": [issue, listBank("List"), cancelListing, listBank("List (second)"), confirmRelease],
  enforce: [issue, pledge(ENFORCE_AFTER_MS), enforce],
  surrender: [issue, transfer, surrender],
};

/** The names of a flow's steps, in order. */
export const stepNames = (flow: Flow): string[] => FLOW_STEPS[flow].map((step) => step.name);

/** `all` is the five life cycles; `issue` alone is the smoke of #26 and is not run again in it. */
export const ALL_FLOWS: readonly Flow[] = ["pledge", "sale", "bank-sale", "enforce", "surrender"];

/** The flows `--flow` names. Left out, it is `issue`. */
export function parseFlows(value: string | undefined): Flow[] {
  if (value === undefined) return ["issue"];
  if (value === "all") return [...ALL_FLOWS];
  if (!(FLOWS as readonly string[]).includes(value))
    throw new SmokeRefusal(`--flow must be one of ${FLOWS.join(", ")} or all, not "${value}"`);
  return [value as Flow];
}

// --- Who pays -----------------------------------------------------------------------------------

/** The collateral a payer puts up and the outputs it pays from, or null when it has no collateral. */
function splitFunds(utxos: UTxO[], adaOnly: boolean): { collateral: UTxO; utxos: UTxO[] } | null {
  // The smallest ADA-only output that is large enough: the others stay free to pay with.
  const collateral = utxos
    .filter((utxo) => isPureAda(utxo) && lovelaceOf(utxo) >= COLLATERAL)
    .sort((a, b) => (lovelaceOf(a) < lovelaceOf(b) ? -1 : lovelaceOf(a) > lovelaceOf(b) ? 1 : 0))[0];
  if (!collateral) return null;
  return {
    collateral,
    utxos: utxos.filter((utxo) => utxo !== collateral && (!adaOnly || isPureAda(utxo))),
  };
}

/**
 * What a payer reserves for one transaction, read from the chain now. The fee sponsor pays with
 * ADA-only outputs; the importer's wallet gives all it holds, because its tUSD-D pays for the Buy.
 */
async function fundsOf(env: SmokeEnv, who: Payer): Promise<{ collateral: UTxO; utxos: UTxO[] }> {
  const { address } = env.parties[who];
  const split = splitFunds(await env.provider.fetchAddressUTxOs(address), who === "feeSponsor");
  if (!split || split.utxos.length === 0)
    throw new SmokeRefusal(
      `${PARTY_KEYS[who].role} (${address}) has no ADA-only output of at least ${ada(COLLATERAL)} to put up as collateral beside an output to pay from, ` +
        "or the chain could not be read (Mesh reports a failed read as no UTxOs)",
    );
  return split;
}

/** What each payer needs for these steps, beyond its collateral. */
function needOf(steps: readonly StepDef[], who: Payer): bigint {
  const own = steps.filter((step) => step.paidBy === who);
  return own.length === 0 ? 0n : own.reduce((sum, step) => sum + FEE_ALLOWANCE + step.locks, SPARE);
}

/** Whole tADA, rounded up, and never less than `pnpm cardano:send` moves. */
const wholeAda = (lovelace: bigint): bigint => {
  const whole = (lovelace + 999_999n) / 1_000_000n;
  return whole < 2n ? 2n : whole;
};

/**
 * Before the first transaction: works out what each paying party needs for the steps ahead and
 * refuses with one message that lists every shortfall and the `pnpm cardano:send` call for it.
 */
async function checkFunds(env: SmokeEnv, steps: readonly StepDef[]): Promise<void> {
  const { network } = env;
  const shortfalls: string[] = [];
  for (const who of ["feeSponsor", "importer"] as const) {
    const need = needOf(steps, who);
    if (need === 0n) continue;
    const { role } = PARTY_KEYS[who];
    const { address } = env.parties[who];
    const send = (lovelace: bigint) =>
      `pnpm cardano:send --network ${network} --from ${who === "feeSponsor" ? "deployer" : "fee-sponsor"} --to ${role} --ada ${String(wholeAda(lovelace))}`;
    const held = (await env.provider.fetchAddressUTxOs(address)).filter(isPureAda);
    const total = held.reduce((sum, utxo) => sum + lovelaceOf(utxo), 0n);
    const split = splitFunds(held, true);
    if (!split) {
      const more = total < need ? [`      ${send(need - total)}`] : [];
      shortfalls.push(
        `  ${role} (${address}) holds ${ada(total)} and no ADA-only output of at least ${ada(COLLATERAL)} to put up as collateral; ` +
          `it needs one, and ${ada(need)} beside it.\n      ${send(COLLATERAL + 1_000_000n)}${more.length > 0 ? `\n${more.join("\n")}` : ""}`,
      );
      continue;
    }
    const paying = total - lovelaceOf(split.collateral);
    if (paying < need)
      shortfalls.push(
        `  ${role} (${address}) holds ${ada(paying)} to pay from beside its collateral output of ${ada(lovelaceOf(split.collateral))} and needs ${ada(need)}.\n` +
          `      ${send(need - paying)}`,
      );
  }
  if (shortfalls.length > 0)
    throw new SmokeRefusal(
      `Not enough test ADA for this run. Nothing was built or sent.\n${shortfalls.join("\n")}\n` +
        "Each send makes a new output at the role that receives it, which is also how a wallet with one large output gets its collateral output. " +
        "A role with nothing to send from is funded from the faucet first (docs/SETUP.md). " +
        "If a balance above looks wrong, check that the chain can be read: Mesh reports a failed read as no UTxOs.",
    );
}

// --- Running a step -----------------------------------------------------------------------------

const POLL_MS = 5_000;
const SETTLE_TIMEOUT_MS = 3 * 60_000;
/** How long after its validity ended a transaction is still looked for, in case the reader is behind. */
const LATE_GRACE_MS = 2 * 60_000;

async function chainTime(env: SmokeEnv): Promise<bigint> {
  return slotToPosixMs(await env.provider.tipSlot(), env.slotConfig);
}

/** The hash of a public key: what a transaction's required signer is named by. */
export const keyHashOf = (publicKey: string): string =>
  String(core.Ed25519PublicKey.fromHex(core.Ed25519PublicKeyHex(publicKey)).hash().hex());

/**
 * Has each party the builder names add its witness, the fee sponsor last, and checks the result:
 * the same body, and a witness of every required key. Nothing unsigned is ever sent.
 */
async function signAll(env: SmokeEnv, built: Built): Promise<string> {
  const order = [...built.requiredSigners].sort(
    (a, b) => Number(a.role === "feeSponsor") - Number(b.role === "feeSponsor"),
  );
  let tx = built.unsignedTx;
  for (const { keyHash, role } of order) {
    const party = Object.values(env.parties).find((candidate) => candidate.keyHash === keyHash);
    if (!party)
      throw new Error(
        `${built.purpose}: no party of this run holds the key ${keyHash} that signs as ${role}`,
      );
    tx = await party.signTx(tx);
    if (readTransaction(tx).txHash !== built.txHash)
      throw new Error(
        `${built.purpose}: the signer for ${role} returned another transaction; nothing was sent`,
      );
  }
  const witnessed = new Set(readKeyWitnesses(tx).map((witness) => keyHashOf(witness.publicKey)));
  const missing = order.filter(({ keyHash }) => !witnessed.has(keyHash));
  if (missing.length > 0)
    throw new Error(
      `${built.purpose}: no witness was added for ${missing.map(({ role, keyHash }) => `${role} (${keyHash})`).join(", ")}; nothing was sent`,
    );
  return tx;
}

/** Waits until `seen` says so, looking again every `pollMs`; false when the time is up. */
async function until(env: SmokeEnv, seen: () => Promise<boolean>): Promise<boolean> {
  const pollMs = env.pollMs ?? POLL_MS;
  for (let waited = 0; ; waited += pollMs) {
    if (await seen()) return true;
    if (waited >= (env.settleTimeoutMs ?? SETTLE_TIMEOUT_MS)) return false;
    await env.sleep(pollMs);
  }
}

/**
 * After a transaction is in a block: waits until the chain reader shows what it did, and checks
 * that the title's datum on the chain is the one the builder said it would be.
 */
async function checkOnChain(env: SmokeEnv, def: StepDef, built: Built): Promise<void> {
  const reader = { provider: env.provider, deployment: env.contracts };
  const payer = env.parties[def.paidBy].address;
  const spent = readTransaction(built.unsignedTx).inputs;

  // The payer's spent outputs are gone: the next step can reserve what is really there.
  const cleared = await until(env, async () => {
    const held = await env.provider.fetchAddressUTxOs(payer);
    return (
      held.length > 0 &&
      !held.some((utxo) =>
        spent.some(
          (input) => input.txHash === utxo.input.txHash && input.outputIndex === utxo.input.outputIndex,
        ),
      )
    );
  });
  if (!cleared)
    throw new Error(
      `${def.name}: ${built.txHash} is in a block, but the chain reader still shows the outputs it spent. Run again with --resume in a few minutes.`,
    );
  if (!("titleId" in built)) return;

  const expected = built.expectedTitleDatum;
  if (expected === null) {
    // Surrender: the token is burned, so no output holds the title any more.
    const gone = await until(env, () =>
      findTitleUtxo(reader, built.titleId).then(
        () => false,
        (error: unknown) => {
          if (error instanceof ChainStateError) return true;
          throw error;
        },
      ),
    );
    if (!gone)
      throw new Error(`${def.name}: the title ${built.titleId} is still on the chain after its Surrender`);
    return;
  }
  const seen = { datum: "" };
  const moved = await until(env, async () => {
    try {
      const title = await findTitleUtxo(reader, built.titleId);
      seen.datum = toCbor(encodeTitleDatum(title.datum));
      return title.ref.txHash === built.txHash;
    } catch (error) {
      if (error instanceof ChainStateError) return false;
      throw error;
    }
  });
  if (!moved)
    throw new Error(
      `${def.name}: ${built.txHash} is in a block, but the chain reader does not show the title in its output. Run again with --resume in a few minutes.`,
    );
  if (seen.datum !== toCbor(encodeTitleDatum(expected)))
    throw new Error(
      `${def.name}: the title's datum on the chain is not the one the builder said this transaction writes (title ${built.titleId}, transaction ${built.txHash})`,
    );
}

/**
 * Whether a transaction an earlier run handed to the node is in a block. While its validity
 * range is open it can still get in, so this waits for it until the range has ended (and a
 * little longer, for a reader that is behind) before it says no. A reader that is down is an
 * error, not a no: nothing is built again on the strength of a failed read.
 */
async function landed(env: SmokeEnv, record: StepRecord): Promise<boolean> {
  const found = () =>
    env.provider.fetchTxInfo(record.txHash).then(
      () => true,
      (error: unknown) => {
        if (isOutage(error)) throw error;
        return false;
      },
    );
  if (await found()) return true;
  const remaining = Date.parse(record.validUntil) + LATE_GRACE_MS - env.now().getTime();
  if (remaining <= 0) return false;
  env.log(
    `  ${record.step}: ${record.txHash} is not in a block yet and can still get into one until ${record.validUntil}: waiting for it`,
  );
  try {
    await waitForTx(env.listener, record.txHash, remaining);
    return true;
  } catch {
    return found();
  }
}

// --- Running flows --------------------------------------------------------------------------------

export type SmokeResult = {
  /** The runs of this call, in order, as they are recorded. */
  runs: RunRecord[];
  /** The Markdown table of their transactions. */
  table: string;
};

/**
 * Runs the flows, one after another, each on a title of its own. With `resume`, a flow whose
 * earlier run did not finish is continued: a step that was handed to the node is looked up on
 * the chain before anything is built again, and is never sent twice while it could still land.
 *
 * Refuses, before the first transaction, when a key is not in the registry in the role a flow
 * needs or when a paying party is short of test ADA.
 */
export async function runSmoke(
  env: SmokeEnv,
  options: { flows: readonly Flow[]; resume: boolean },
): Promise<SmokeResult> {
  const { flows, resume } = options;
  const progress: Progress = env.progress.read() ?? { network: env.network, runs: [] };
  if (progress.network !== env.network)
    throw new SmokeRefusal(`the progress file is for ${progress.network}, not ${env.network}`);
  const save = () => env.progress.write(progress);
  const stamp = () => env.now().toISOString();

  await checkRegistry(env, flows);

  // The run of each flow: the unfinished one of an earlier call when resuming, or a new one.
  const planned = flows.map((flow) => {
    const earlier = [...progress.runs].reverse().find((run) => run.flow === flow && run.finishedAt === null);
    if (resume && earlier) return { run: earlier, isNew: false };
    if (resume) env.log(`${flow}: nothing unfinished to resume; starting it from Issue`);
    else if (earlier)
      env.log(
        `${flow}: an earlier run stopped after ${earlier.steps.length} step(s) and is left as it is (use --resume to continue it)`,
      );
    const run: RunRecord = { flow, titleId: null, startedAt: stamp(), finishedAt: null, steps: [] };
    return { run, isNew: true };
  });

  const ahead = planned.flatMap(({ run }) =>
    FLOW_STEPS[run.flow].filter(
      (def) => !run.steps.some((step) => step.step === def.name && step.confirmedAt !== null),
    ),
  );
  await checkFunds(env, ahead);

  for (const { run, isNew } of planned) {
    if (isNew) progress.runs.push(run);
    const steps = FLOW_STEPS[run.flow];
    env.log(`\n${run.flow}: ${steps.map((step) => step.name).join(" -> ")}`);
    if (steps.includes(enforce))
      env.log(
        `  this flow waits between Pledge and Enforce until the pledge can be enforced: ${String(ENFORCE_AFTER_MS / 60_000n)} minutes after the Pledge is built`,
      );

    for (const def of steps) {
      const recorded = run.steps.find((step) => step.step === def.name);
      if (recorded?.confirmedAt) {
        env.log(`  ${def.name}: done earlier, ${txLink(env.network, recorded.txHash)}`);
        continue;
      }
      if (recorded) {
        // Handed to the node by an earlier call: looked up before anything is built again.
        if (await landed(env, recorded)) {
          recorded.confirmedAt = stamp();
          save();
          env.log(
            `  ${def.name}: sent earlier and found in a block, ${txLink(env.network, recorded.txHash)}`,
          );
          continue;
        }
        run.steps.splice(run.steps.indexOf(recorded), 1);
        save();
        env.log(
          `  ${def.name}: ${recorded.txHash} never got into a block and no longer can; building it again`,
        );
      }

      await def.before?.({ env, run, chainNow: await chainTime(env) });
      const sponsor = env.parties.feeSponsor;
      const ctx: BuildContext = {
        network: env.network,
        deployment: env.contracts,
        provider: env.provider,
        slotConfig: env.slotConfig,
        sponsor: {
          address: sponsor.address,
          keyHash: sponsor.keyHash,
          ...(await fundsOf(env, "feeSponsor")),
        },
        ...(env.evaluator ? { evaluator: env.evaluator } : {}),
        ...(def.demo ? { demoMode: true } : {}),
      };
      const built = await def.build({ env, ctx, run, chainNow: await chainTime(env) });
      const signed = await signAll(env, built);

      // Recorded before it is sent: a stop between the two cannot lose the transaction's hash.
      if ("titleId" in built) run.titleId ??= built.titleId;
      const record: StepRecord = {
        step: def.name,
        txHash: built.txHash,
        validUntil: new Date(Number(built.validity.toMs)).toISOString(),
        submittedAt: stamp(),
        confirmedAt: null,
      };
      run.steps.push(record);
      save();

      const txHash = await env.provider.submitTx(signed);
      if (txHash !== built.txHash)
        throw new Error(
          `${def.name}: the node answered with ${txHash}, not the hash of what was built (${built.txHash})`,
        );
      env.log(`  ${def.name}: sent, ${txLink(env.network, txHash)}`);
      await waitForTx(env.listener, txHash, env.confirmTimeoutMs);
      await checkOnChain(env, def, built);
      record.confirmedAt = stamp();
      save();
      env.log(`  ${def.name}: in a block, and the chain shows what the builder said`);
    }
    run.finishedAt = stamp();
    save();
  }

  const runs = planned.map(({ run }) => run);
  return { runs, table: progressTable(env.network, runs) };
}
