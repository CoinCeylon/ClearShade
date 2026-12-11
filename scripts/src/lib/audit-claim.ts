import { pureCircuits } from "@clearshade/financing-registry/public";
import { createClaimsReader, isActive, type ClaimView, type LedgerSource } from "@clearshade/midnight";

import {
  appendAuditLog,
  AUDIT_LOG_FILE,
  AUDIT_TAGS_FILE,
  membersFile,
  readAuditTags,
  readMembers,
  type AuditTags,
  type Members,
  type RecordsNetwork,
  type RecordsPlace,
} from "./consortium-records.js";

/*
 * The consortium auditor's check of one claim (#27, item 5; DESIGN §6.5): which member bank
 * registered the claim under a shipment key?
 *
 * Every claim holds `audit_commitment = auditCommitment(audit tag, key)`, built by the circuit
 * from the registering member's own tag. The auditor holds every member's tag, so it tries each
 * one and finds the bank, without that bank's cooperation and without any transaction: the
 * claim is read from the indexer.
 *
 * A tag is trusted only if it hashes to the leaf recorded for its bank (`memberLeaf(tag)`), as
 * the auditor checked when the bank handed it over. A tag that does not is flagged and takes no
 * part in the verdict: a wrong tag could name the wrong bank.
 *
 * This is a deliberate governance power, used only under consortium rules. Nothing here prints,
 * logs or returns an audit tag. The hashes are the contract's own exported circuits.
 */

const fromHex = (hex: string): Uint8Array => Uint8Array.from(Buffer.from(hex, "hex"));
const toHex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");

export type Flag = {
  party: string;
  /** `no_leaf`: no leaf is recorded for the party. `leaf_mismatch`: the tag does not hash to it. */
  reason: "no_leaf" | "leaf_mismatch";
};

export type AuditVerdict =
  /** No claim is stored under the key. */
  | { outcome: "no_claim" }
  /** Exactly one trusted tag gives the claim's audit commitment. */
  | { outcome: "identified"; party: string }
  /** No trusted tag does: the claim is not from a member the auditor holds a tag for. */
  | { outcome: "no_match" }
  /** More than one does, which means one tag is filed under two names. A person has to look. */
  | { outcome: "ambiguous"; parties: string[] };

export type AuditResult = {
  verdict: AuditVerdict;
  /** Tags that were not trusted, by party. */
  flagged: Flag[];
  /** How many tags took part. */
  tested: number;
};

/** Tests every trusted tag against the claim. Pure: the same inputs always give the same answer. */
export function auditClaim(input: {
  key: Uint8Array;
  claim: Pick<ClaimView, "auditCommitment"> | null;
  tags: AuditTags;
  members: Members;
}): AuditResult {
  const flagged: Flag[] = [];
  const trusted: { party: string; tag: Uint8Array }[] = [];
  for (const [party, tagHex] of Object.entries(input.tags).sort(([a], [b]) => a.localeCompare(b))) {
    const tag = fromHex(tagHex);
    const member = input.members[party];
    if (member === undefined) flagged.push({ party, reason: "no_leaf" });
    else if (toHex(pureCircuits.memberLeaf(tag)) !== member.leaf)
      flagged.push({ party, reason: "leaf_mismatch" });
    else trusted.push({ party, tag });
  }

  if (input.claim === null) return { verdict: { outcome: "no_claim" }, flagged, tested: trusted.length };
  const wanted = toHex(input.claim.auditCommitment);
  const parties = trusted
    .filter(({ tag }) => toHex(pureCircuits.auditCommitment(tag, input.key)) === wanted)
    .map(({ party }) => party);
  const [party] = parties;
  const verdict: AuditVerdict =
    party === undefined
      ? { outcome: "no_match" }
      : parties.length === 1
        ? { outcome: "identified", party }
        : { outcome: "ambiguous", parties };
  return { verdict, flagged, tested: trusted.length };
}

export function parseKey(value: string | undefined): Uint8Array {
  if (value === undefined) throw new Error("--key is required: the shipment key, 64 hexadecimal characters");
  const hex = value.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(hex)) throw new Error("--key must be 64 hexadecimal characters (32 bytes)");
  return fromHex(hex);
}

export type AuditRun = {
  /** Where the claim is read from: the indexer, or the simulated registry in a test. */
  source: LedgerSource;
  place: RecordsPlace;
  network: RecordsNetwork;
  contractAddress: string;
  key: Uint8Array;
  /** The time written to the audit log. */
  now: () => Date;
  log: (line: string) => void;
};

const iso = (blockTime: bigint): string => new Date(Number(blockTime) * 1000).toISOString();

/**
 * One audit: reads the claim, tests the tags, prints the answer and appends it to the audit
 * log. Sends no transaction. The lines it prints and the line it logs name parties, never tags.
 */
export async function runAudit(run: AuditRun): Promise<AuditResult> {
  const tags = readAuditTags(run.place.root);
  const members = readMembers(run.place.root, run.network);
  if (Object.keys(tags).length === 0)
    throw new Error(`${AUDIT_TAGS_FILE} holds no audit tag: there is nothing to test a claim against`);

  const reader = createClaimsReader(run.source, run.contractAddress);
  const claim = await reader.readClaim(run.key);
  const blockTime = await reader.latestBlockTime();
  const result = auditClaim({ key: run.key, claim, tags, members });

  for (const { party, reason } of result.flagged)
    run.log(
      reason === "no_leaf"
        ? `FLAGGED    ${party}: no leaf is recorded for it in ${membersFile(run.network)}; its tag was not used`
        : `FLAGGED    ${party}: its audit tag does not hash to the leaf recorded for it; the tag was not used`,
    );
  if (claim === null) run.log("claim      none is stored under this key");
  else
    run.log(
      `claim      registered ${iso(claim.registeredAt)}, expires ${iso(claim.expiresAt)}` +
        ` (${isActive(claim, blockTime) ? "live" : "expired"})`,
    );
  const { verdict } = result;
  if (verdict.outcome === "identified") run.log(`registered by ${verdict.party}`);
  if (verdict.outcome === "no_match")
    run.log(`no member matches (${result.tested} audit tag${result.tested === 1 ? "" : "s"} tested)`);
  if (verdict.outcome === "ambiguous")
    run.log(`AMBIGUOUS  ${verdict.parties.join(", ")} hold the same audit tag in ${AUDIT_TAGS_FILE}`);

  appendAuditLog(run.place, {
    at: run.now().toISOString(),
    network: run.network,
    contractAddress: run.contractAddress,
    // Public: the key is the claim's place in the registry's `claims` map.
    key: toHex(run.key),
    outcome: verdict.outcome,
    ...(verdict.outcome === "identified" ? { party: verdict.party } : {}),
    ...(verdict.outcome === "ambiguous" ? { parties: verdict.parties } : {}),
    ...(claim === null
      ? {}
      : {
          registeredAt: iso(claim.registeredAt),
          expiresAt: iso(claim.expiresAt),
          live: isActive(claim, blockTime),
        }),
    tested: result.tested,
    flagged: result.flagged,
  });
  run.log(`recorded   ${AUDIT_LOG_FILE}`);
  return result;
}
