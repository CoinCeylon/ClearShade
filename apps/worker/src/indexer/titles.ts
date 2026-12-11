/*
 * Indexing titles (issue #33, steps 5 to 7; DESIGN §5.6 "Indexing", threat T20).
 *
 * A title is found by its token, never by an address: the list of assets under the title policy
 * says which titles exist, and each title's history is the list of transactions that touched its
 * token. The title script's address is used only to notice that something changed. An output
 * counts as a title only if it holds exactly one unit under the title policy, sits at the title
 * script's address and has a datum the strict codec reads. Anything else is recorded as
 * `invalid_datum` and logged; nothing about it is guessed, and no event is written for it.
 *
 * One title is brought up to date by reading its whole history again and comparing it with what
 * is stored (`reconcileTitle`). That one path serves a new title, several changes between two
 * polls, a restart, and a rollback:
 *   - a stored event whose transaction is gone, or is now in another block, is deleted;
 *   - an event the chain has and the store does not is inserted, in chain order;
 *   - the title row is set from the last transaction; with no transaction left it is `issuing` again;
 *   - feed events are appended for transactions that were not announced before, and
 *     `title.resynced` when stored events had to be deleted.
 * All of it is written in one database transaction, so a stop in the middle leaves nothing half done.
 *
 * A title the platform has no row for (minted without the platform's issue endpoint) is not
 * indexed: the row needs the bill's fields, which the chain does not have. It is logged once.
 */
import {
  policyQuantity,
  quantityOf,
  type ChainReader,
  type ChainTip,
  type ChainTx,
} from "@clearshade/api/chain";
import {
  and,
  eq,
  events,
  financingRequests,
  inArray,
  isNull,
  titleEvents,
  titles,
  transactions,
  type Db,
} from "@clearshade/api/db";
import { appendEvents, type NewEvent } from "@clearshade/api/events";
import { decodeTitleDatum, tryDecode, type TitleDatum } from "@clearshade/cardano/codecs";

import type { Log } from "../runtime/logger.js";
import { classify, datumToJson, type TitleEventKind } from "./classify.js";
import type { IndexTargets } from "./targets.js";

/** Which organisation holds a key hash, or null if the platform does not know. */
export type OrganisationOfKeyHash = (keyHash: string) => Promise<string | null>;

export type TitlesDeps = {
  db: Db;
  chain: ChainReader;
  targets: IndexTargets;
  log: Log;
  rollbackWindowBlocks: number;
  organisationOfKeyHash: OrganisationOfKeyHash;
};

export type TitlesReport = { titles: number; reconciled: number; unknown: number };

type TitleRow = typeof titles.$inferSelect;

/** Titles on chain that the platform has no row for, logged once per process. */
const reportedUnknown = new Set<string>();

export async function indexTitles(deps: TitlesDeps, tip: ChainTip): Promise<TitlesReport> {
  const { db, chain, log } = deps;
  const target = deps.targets.title;
  const report: TitlesReport = { titles: 0, reconciled: 0, unknown: 0 };
  if (target === null) return report;

  const assets = await chain.policyAssets(target.policyId);
  const outputs = await chain.scriptUtxos(target.address);
  // Where each title is now, among the outputs that hold exactly one unit under the policy.
  const located = new Map<string, { txHash: string; outputIndex: number }>();
  for (const output of outputs) {
    if (policyQuantity(output, target.policyId) !== 1n) continue;
    const token = output.assets.find((asset) => asset.policyId === target.policyId && asset.quantity === 1n);
    if (token !== undefined) located.set(token.assetName, output);
  }

  const rows = new Map((await db.select().from(titles)).map((row) => [row.titleId, row]));
  const onChain = new Set<string>();
  report.titles = assets.length;

  for (const asset of assets) {
    onChain.add(asset.assetName);
    const row = rows.get(asset.assetName);
    if (row === undefined) {
      report.unknown += 1;
      if (!reportedUnknown.has(asset.assetName)) {
        reportedUnknown.add(asset.assetName);
        log.warn(
          { alert: "title-unknown", titleId: asset.assetName },
          "a title token exists that the platform did not issue: not indexed",
        );
      }
      continue;
    }
    const at = located.get(asset.assetName);
    let changed: boolean;
    if (asset.quantity === 0n) changed = row.status !== "surrendered";
    else if (at === undefined) changed = row.status !== "invalid_datum";
    else changed = row.utxoTxHash !== at.txHash || row.utxoIndex !== at.outputIndex;

    if (!changed && (await rolledBack(deps, row, tip))) changed = true;
    if (changed && (await reconcileTitle(deps, row))) report.reconciled += 1;
  }

  // A title that was seen on chain and whose token is no longer listed at all: its mint was rolled back.
  for (const row of rows.values())
    if (!onChain.has(row.titleId) && row.lastTxHash !== null && (await reconcileTitle(deps, row)))
      report.reconciled += 1;
  return report;
}

/** Whether the title's latest transaction, if it is recent, has left the block stored for it. */
async function rolledBack(deps: TitlesDeps, row: TitleRow, tip: ChainTip): Promise<boolean> {
  if (row.lastTxHash === null || row.blockHeight === null) return false;
  if (BigInt(tip.height) - row.blockHeight > BigInt(deps.rollbackWindowBlocks)) return false;
  const tx = await deps.chain.tx(row.lastTxHash);
  return tx === null || tx.blockHash !== row.blockHash;
}

type Step = {
  tx: ChainTx;
  /** The event the transaction is, or null when it has none (unreadable, or a change the table does not list). */
  kind: TitleEventKind | null;
  /** The datum after the transaction; null when the token was burned or the output is unreadable. */
  datum: TitleDatum | null;
  holderBefore: string | null;
  buyer: string | null;
  outputIndex: number | null;
};

/** Reads a title's history from the chain. Returns null if the chain changed while it was being read. */
async function replay(deps: TitlesDeps, titleId: string, address: string, policyId: string) {
  const { chain, log } = deps;
  const txs: ChainTx[] = [];
  for (const entry of await chain.assetTxs(policyId, titleId)) {
    const tx = await chain.tx(entry.txHash);
    // Listed a moment ago and gone now: a rollback is under way. The next run reads it again.
    if (tx === null) return null;
    txs.push(tx);
  }
  txs.sort((a, b) => a.blockHeight - b.blockHeight || a.txIndex - b.txIndex);

  const steps: Step[] = [];
  let state: TitleDatum | null = null;
  let unreadable = false;
  let burned = false;
  for (const tx of txs) {
    const holders = tx.outputs.filter((output) => quantityOf(output, policyId, titleId) > 0n);
    const [output] = holders;
    const holderBefore = state?.holder ?? null;
    const buyer = state?.status.kind === "Listed" ? state.status.terms.buyer : null;
    if (output === undefined) {
      // No output holds the token: it was burned.
      const kind = unreadable ? null : classify(state, null);
      if (kind === null && !unreadable)
        log.error(
          { alert: "title-burned-unexpectedly", titleId, txHash: tx.hash },
          "a title that was not active was burned",
        );
      steps.push({ tx, kind, datum: null, holderBefore, buyer, outputIndex: null });
      burned = true;
      state = null;
      continue;
    }
    burned = false;
    let problem: string | null = null;
    if (holders.length > 1 || quantityOf(output, policyId, titleId) !== 1n) problem = "title-token-split";
    else if (output.address !== address) problem = "title-escaped";
    else if (policyQuantity(output, policyId) !== 1n) problem = "title-with-other-tokens";
    const decoded =
      problem !== null || output.inlineDatum === null
        ? undefined
        : tryDecode(decodeTitleDatum, output.inlineDatum);
    if (decoded === undefined || !decoded.ok) {
      log.error(
        { alert: problem ?? "title-datum-invalid", titleId, txHash: tx.hash },
        "a title's token is in an output the indexer cannot read: recorded as invalid_datum",
      );
      unreadable = true;
      state = null;
      steps.push({ tx, kind: null, datum: null, holderBefore, buyer, outputIndex: output.outputIndex });
      continue;
    }
    // After an unreadable output nothing is named: the state before it is not known.
    const kind = unreadable ? null : classify(state, decoded.value);
    if (kind === null && !unreadable)
      log.error(
        { alert: "title-change-unknown", titleId, txHash: tx.hash },
        "a title changed in a way the indexer has no name for",
      );
    steps.push({ tx, kind, datum: decoded.value, holderBefore, buyer, outputIndex: output.outputIndex });
    state = decoded.value;
  }
  return { steps, state, unreadable, burned };
}

const STATUS = { Active: "active", Pledged: "pledged", Listed: "listed" } as const;

/** Brings one title up to date with the chain. Returns whether anything was written. */
export async function reconcileTitle(deps: TitlesDeps, row: TitleRow): Promise<boolean> {
  const { db, log } = deps;
  const target = deps.targets.title;
  if (target === null) return false;
  const titleId = row.titleId;
  const history = await replay(deps, titleId, target.address, target.policyId);
  if (history === null) return false;
  const { steps, state, unreadable, burned } = history;
  const last = steps.at(-1);

  const status: TitleRow["status"] =
    last === undefined
      ? "issuing"
      : unreadable
        ? "invalid_datum"
        : burned
          ? "surrendered"
          : state === null
            ? "invalid_datum"
            : STATUS[state.status.kind];
  const readable = !unreadable && !burned && state !== null;
  const next = {
    status,
    holderKeyHash: readable ? state.holder : row.holderKeyHash,
    utxoTxHash: last === undefined || last.outputIndex === null ? null : last.tx.hash,
    utxoIndex: last === undefined ? null : last.outputIndex,
    lastTxHash: last?.tx.hash ?? null,
    blockHash: last?.tx.blockHash ?? null,
    slot: last === undefined ? null : BigInt(last.tx.slot),
    blockHeight: last === undefined ? null : BigInt(last.tx.blockHeight),
    datum: readable ? datumToJson(state) : null,
    updatedAt: new Date(),
  };

  // Who hears of each change. Key hashes are looked up before the transaction opens.
  const organisations = new Map<string, string | null>();
  const organisationOf = async (keyHash: string | null): Promise<string | null> => {
    if (keyHash === null) return null;
    if (!organisations.has(keyHash)) organisations.set(keyHash, await deps.organisationOfKeyHash(keyHash));
    return organisations.get(keyHash) ?? null;
  };
  const named = steps.filter((step): step is Step & { kind: TitleEventKind } => step.kind !== null);
  const audiences = new Map<string, (string | null)[]>();
  for (const step of named) {
    const audience = [
      await organisationOf(step.holderBefore),
      await organisationOf(step.datum?.holder ?? null),
    ];
    // The buyer side of a listing hears of the listing and of the sale.
    if (step.kind === "listed" && step.datum?.status.kind === "Listed")
      audience.push(await organisationOf(step.datum.status.terms.buyer));
    if (step.kind === "sold") audience.push(await organisationOf(step.buyer));
    audiences.set(step.tx.hash, audience);
  }
  const currentHolder = await organisationOf(next.holderKeyHash);

  return db.transaction(async (tx) => {
    const stored = await tx.select().from(titleEvents).where(eq(titleEvents.titleId, titleId));
    const key = (kind: string, txHash: string, blockHash: string | null) =>
      `${kind}:${txHash}:${blockHash ?? ""}`;
    const wanted = new Set(named.map((step) => key(step.kind, step.tx.hash, step.tx.blockHash)));
    const have = new Set(stored.map((event) => key(event.kind, event.txHash, event.blockHash)));
    const stale = stored.filter((event) => !wanted.has(key(event.kind, event.txHash, event.blockHash)));
    const fresh = named.filter((step) => !have.has(key(step.kind, step.tx.hash, step.tx.blockHash)));

    const unchanged =
      stale.length === 0 &&
      fresh.length === 0 &&
      row.status === next.status &&
      row.lastTxHash === next.lastTxHash &&
      row.blockHash === next.blockHash &&
      row.utxoTxHash === next.utxoTxHash &&
      row.utxoIndex === next.utxoIndex;
    if (unchanged) return false;

    if (stale.length > 0)
      await tx.delete(titleEvents).where(
        inArray(
          titleEvents.id,
          stale.map((event) => event.id),
        ),
      );
    for (const step of fresh)
      await tx.insert(titleEvents).values({
        titleId,
        kind: step.kind,
        txHash: step.tx.hash,
        blockHash: step.tx.blockHash,
        slot: BigInt(step.tx.slot),
        blockHeight: BigInt(step.tx.blockHeight),
        txIndex: step.tx.txIndex,
        blockTime: step.tx.blockTime,
        data: { outputIndex: step.outputIndex, datum: datumToJson(step.datum) },
      });
    await tx.update(titles).set(next).where(eq(titles.titleId, titleId));
    if (steps.length > 0)
      await tx
        .update(transactions)
        .set({ titleId })
        .where(
          and(
            inArray(
              transactions.txHash,
              steps.map((step) => step.tx.hash),
            ),
            isNull(transactions.titleId),
          ),
        );

    // The bank that financed this title, and no other bank.
    const banks = (
      await tx
        .select({ bankOrgId: financingRequests.bankOrgId })
        .from(financingRequests)
        .where(
          and(
            eq(financingRequests.titleId, titleId),
            inArray(financingRequests.status, ["accepted", "pledged", "closed"]),
          ),
        )
    ).map((request) => request.bankOrgId);
    const everyone = (extra: (string | null)[]) => [
      ...new Set([row.carrierOrgId, ...banks, ...extra].filter((id): id is string => id !== null)),
    ];

    const announced = await tx
      .select({ audienceOrgId: events.audienceOrgId, type: events.type, subjectId: events.subjectId })
      .from(events)
      .where(eq(events.titleId, titleId));
    const told = new Set(
      announced.map((event) => `${event.audienceOrgId}:${event.type}:${event.subjectId ?? ""}`),
    );

    const feed: NewEvent[] = [];
    if (stale.length > 0) {
      const still = new Set(steps.map((step) => step.tx.hash));
      const withdrawn = [...new Set(stale.map((event) => event.txHash))].filter((hash) => !still.has(hash));
      for (const audienceOrgId of everyone([currentHolder]))
        feed.push({
          audienceOrgId,
          type: "title.resynced",
          titleId,
          data: { status: next.status, withdrawn },
        });
    }
    for (const step of fresh) {
      const type = `title.${step.kind}`;
      const statusAfter = step.datum === null ? "surrendered" : STATUS[step.datum.status.kind];
      for (const audienceOrgId of everyone(audiences.get(step.tx.hash) ?? [])) {
        // A transaction that was announced, rolled back and confirmed again is not announced twice.
        if (told.has(`${audienceOrgId}:${type}:${step.tx.hash}`)) continue;
        feed.push({
          audienceOrgId,
          type,
          titleId,
          subjectId: step.tx.hash,
          data: { txHash: step.tx.hash, status: statusAfter },
        });
      }
    }
    await appendEvents(tx, feed);
    log.info(
      { titleId, status: next.status, added: fresh.length, removed: stale.length, events: feed.length },
      stale.length > 0 ? "title resynced after a rollback" : "title indexed",
    );
    return true;
  });
}
