import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

import { z } from "zod";

/*
 * What the consortium keeps about its member banks (#27, items 3 and 4; DESIGN §6.5), in files
 * git ignores:
 *
 *   .keys/consortium/audit-tags.json           { "<party>": "<audit tag, 64 hex>" }
 *   .keys/consortium/members.json              { "<party>": { "leaf": "<64 hex>", "index": 0 } }
 *   .keys/consortium/members-undeployed.json   the same, for the local network
 *   .keys/consortium/audit-log.jsonl           one line per audit of a claim
 *
 * One format, read and written here and nowhere else: `pnpm onboard:bank`, `pnpm deploy:midnight`
 * and `pnpm audit:claim` all go through this file. Each object is keyed by the party's name.
 *
 * An audit tag is not a member secret, but it is nearly as sensitive: whoever holds a bank's tag
 * can tell which claims in the registry are that bank's. It is given to the consortium auditor
 * and to nobody else, so nothing here prints one, no error quotes one, and nothing is written
 * where git would not ignore it. A member's leaf and index are public on the ledger; which bank
 * sits at which index is not, and stays in these files.
 *
 * The audit tags do not depend on a network. The member indexes do: each deployment has its own
 * tree. A tag is kept after its member is removed, because that bank's old claims must still be
 * attributable.
 */

export const AUDIT_TAGS_FILE = ".keys/consortium/audit-tags.json";
export const AUDIT_LOG_FILE = ".keys/consortium/audit-log.jsonl";

export type RecordsNetwork = "preview" | "undeployed";

/** Where the member indexes of one deployment are kept. Preview's is the file the issue names. */
export const membersFile = (network: RecordsNetwork): string =>
  network === "preview" ? ".keys/consortium/members.json" : `.keys/consortium/members-${network}.json`;

const Hex32 = z.string().regex(/^[0-9a-f]{64}$/);
const PartyName = z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/);

export const AuditTagsSchema = z.record(PartyName, Hex32);
export type AuditTags = z.infer<typeof AuditTagsSchema>;

export const MemberRecordSchema = z.strictObject({
  leaf: Hex32,
  /** The leaf's place in the member tree: 0 to 1023. */
  index: z.number().int().min(0).max(1023),
});
export type MemberRecord = z.infer<typeof MemberRecordSchema>;
export const MembersSchema = z.record(PartyName, MemberRecordSchema);
export type Members = z.infer<typeof MembersSchema>;

/** A records file holds something else than this format. The message names the file, never its content. */
export class RecordsError extends Error {
  readonly file: string;
  constructor(file: string, what: string) {
    super(`${file} ${what}`);
    this.name = "RecordsError";
    this.file = file;
  }
}

export type RecordsPlace = {
  /** The repository root, or a temporary folder in a test. */
  root: string;
  /** Whether git ignores a path relative to the root. Nothing is written where it does not. */
  isIgnored: (relativePath: string) => boolean;
};

function readJson<T>(root: string, file: string, schema: z.ZodType<T>, empty: T): T {
  const path = resolve(root, file);
  if (!existsSync(path)) return empty;
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new RecordsError(file, "is not JSON");
  }
  const parsed = schema.safeParse(value);
  // The reason is left out on purpose: a zod message can quote what it read.
  if (!parsed.success) throw new RecordsError(file, "is not in the format of the consortium's records");
  return parsed.data;
}

/** Replaces a records file in one step, with mode 0600, in a folder of mode 0700. */
function writeJson(place: RecordsPlace, file: string, value: unknown): void {
  if (!place.isIgnored(file))
    throw new Error(
      `${file} is not git-ignored, so nothing is written there. Add ".keys/" to .gitignore first.`,
    );
  const path = resolve(place.root, file);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  renameSync(temporary, path);
}

/** Every audit tag the consortium holds, by party. Empty when there is no file yet. */
export const readAuditTags = (root: string): AuditTags =>
  readJson(root, AUDIT_TAGS_FILE, AuditTagsSchema, {});

/** The member indexes of one deployment, by party. Empty when there is no file yet. */
export const readMembers = (root: string, network: RecordsNetwork): Members =>
  readJson(root, membersFile(network), MembersSchema, {});

export const writeAuditTags = (place: RecordsPlace, tags: AuditTags): void =>
  writeJson(place, AUDIT_TAGS_FILE, AuditTagsSchema.parse(tags));

export const writeMembers = (place: RecordsPlace, network: RecordsNetwork, members: Members): void =>
  writeJson(place, membersFile(network), MembersSchema.parse(members));

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");

export type MemberFacts = {
  party: string;
  /** `auditTag(member secret)`, as the contract computes it. */
  auditTag: Uint8Array;
  /** `memberLeaf(audit tag)`. */
  leaf: Uint8Array;
  /** Where the ledger shows that leaf. */
  index: number;
};

/**
 * What `recordMembers` would refuse, checked without writing: a party whose recorded audit tag
 * or leaf is not the one its member secret gives now. That means the secret was replaced, and
 * the bank's leaf on the ledger no longer belongs to it; a person has to look.
 */
export function recordProblems(
  root: string,
  network: RecordsNetwork,
  members: readonly Pick<MemberFacts, "party" | "auditTag" | "leaf">[],
): string[] {
  const tags = readAuditTags(root);
  const recorded = readMembers(root, network);
  const problems: string[] = [];
  for (const { party, auditTag, leaf } of members) {
    const tag = tags[party];
    if (tag !== undefined && tag !== hex(auditTag))
      problems.push(`${AUDIT_TAGS_FILE} holds another audit tag for ${party} than its member secret gives`);
    const member = recorded[party];
    if (member !== undefined && member.leaf !== hex(leaf))
      problems.push(`${membersFile(network)} holds another leaf for ${party} than its member secret gives`);
  }
  return problems;
}

/**
 * Records each member's audit tag and its place in the member tree. A record that is already
 * there and the same is left alone; the index follows the ledger (a bank that was removed and
 * added again has a new one). Returns the parties whose records changed. Throws, before writing
 * anything, on a problem `recordProblems` names.
 */
export function recordMembers(
  place: RecordsPlace,
  network: RecordsNetwork,
  members: readonly MemberFacts[],
): { tags: string[]; indexes: string[] } {
  const problems = recordProblems(place.root, network, members);
  if (problems.length > 0)
    throw new Error([...problems, "Nothing was written: look at the files yourself."].join("\n"));

  const tags = { ...readAuditTags(place.root) };
  const recorded = { ...readMembers(place.root, network) };
  const changed = { tags: [] as string[], indexes: [] as string[] };
  for (const { party, auditTag, leaf, index } of members) {
    if (tags[party] === undefined) {
      tags[party] = hex(auditTag);
      changed.tags.push(party);
    }
    if (recorded[party]?.index !== index) {
      recorded[party] = { leaf: hex(leaf), index };
      changed.indexes.push(party);
    }
  }
  if (changed.tags.length > 0) writeAuditTags(place, tags);
  if (changed.indexes.length > 0) writeMembers(place, network, recorded);
  return changed;
}

/** Adds one line to the audit log. The file is created with mode 0600. */
export function appendAuditLog(place: RecordsPlace, entry: Record<string, unknown>): void {
  if (!place.isIgnored(AUDIT_LOG_FILE))
    throw new Error(
      `${AUDIT_LOG_FILE} is not git-ignored, so nothing is written there. Add ".keys/" to .gitignore first.`,
    );
  const path = resolve(place.root, AUDIT_LOG_FILE);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  appendFileSync(path, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
}
