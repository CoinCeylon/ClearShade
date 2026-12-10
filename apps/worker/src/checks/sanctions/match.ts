/**
 * Matching a name against a sanctions snapshot (issue #59). Pure: no I/O, no network, no clock. The
 * snapshot is indexed once, and screening a name reads only that index.
 */
import type { SanctionsEntry, SanctionsSnapshot, SanctionsSource } from "@clearshade/shared";

import { normaliseName, type ScreenedName } from "./normalise.js";

export const DEFAULT_MATCH_THRESHOLD = 0.92;

const PREFIX_SCALE = 0.1;
const MAX_PREFIX = 4;
/** Winkler's boost applies only to strings that are already similar. */
const BOOST_FROM = 0.7;

/** Jaro similarity: 0 to 1. */
export function jaro(a: string, b: string): number {
  if (a === b) return a.length === 0 ? 0 : 1;
  if (a.length === 0 || b.length === 0) return 0;
  const window = Math.max(0, Math.floor(Math.max(a.length, b.length) / 2) - 1);
  const aMatched = new Array<boolean>(a.length).fill(false);
  const bMatched = new Array<boolean>(b.length).fill(false);
  let matches = 0;
  for (let i = 0; i < a.length; i++) {
    const end = Math.min(b.length - 1, i + window);
    for (let j = Math.max(0, i - window); j <= end; j++) {
      if (bMatched[j] || a[i] !== b[j]) continue;
      aMatched[i] = true;
      bMatched[j] = true;
      matches += 1;
      break;
    }
  }
  if (matches === 0) return 0;
  let transpositions = 0;
  let j = 0;
  for (let i = 0; i < a.length; i++) {
    if (!aMatched[i]) continue;
    while (!bMatched[j]) j += 1;
    if (a[i] !== b[j]) transpositions += 1;
    j += 1;
  }
  return (matches / a.length + matches / b.length + (matches - transpositions / 2) / matches) / 3;
}

/** Jaro-Winkler similarity with prefix scale 0.1 over at most four leading characters. */
export function jaroWinkler(a: string, b: string): number {
  const base = jaro(a, b);
  if (base < BOOST_FROM) return base;
  let prefix = 0;
  while (prefix < MAX_PREFIX && prefix < a.length && a[prefix] === b[prefix]) prefix += 1;
  return base + prefix * PREFIX_SCALE * (1 - base);
}

/** The Jaro value below which no prefix boost can lift Jaro-Winkler to `floor`. */
const leastJaro = (floor: number) => (floor - MAX_PREFIX * PREFIX_SCALE) / (1 - MAX_PREFIX * PREFIX_SCALE);

/**
 * Jaro-Winkler, or 0 when the two lengths alone show the score cannot reach `floor`. Jaro is at most
 * (2 + shorter/longer) / 3, and the prefix boost adds at most 0.4 of what is missing, so most pairs of
 * very different length are settled without comparing a character. A score at or above `floor` is exact.
 */
export function jaroWinklerFrom(floor: number, a: string, b: string): number {
  const shorter = Math.min(a.length, b.length);
  const longer = Math.max(a.length, b.length);
  if (longer === 0 || (2 + shorter / longer) / 3 < leastJaro(floor)) return 0;
  return jaroWinkler(a, b);
}

/** The share of the smaller set's words that the other set also has. */
function overlap(left: ReadonlySet<string>, right: ReadonlySet<string>): number {
  if (left.size === 0 || right.size === 0) return 0;
  const [small, large] = left.size <= right.size ? [left, right] : [right, left];
  let shared = 0;
  for (const token of small) if (large.has(token)) shared += 1;
  return shared / small.size;
}

/**
 * Token-set similarity: the share of the shorter name's words that the longer name also has, whatever
 * their order. 1 when one name's words are all in the other ("STAR SANCTIONED" and "SANCTIONED STAR", or
 * a listed name inside a longer party name); 0 when either has no words.
 */
export function tokenSetSimilarity(a: readonly string[], b: readonly string[]): number {
  return overlap(new Set(a), new Set(b));
}

/**
 * A name with what scoring needs worked out once: its set of words and a count of its characters.
 *
 * The counts need 16 bits. A name from a document is screened only up to `MAX_NAME_LENGTH` (200)
 * characters, but a listed name is compared at whatever length the snapshot gives it: the schema allows
 * 500 characters, and a listed name of 300 letters is a potential match for a document's name of 200.
 * One letter can therefore stand more than 255 times in a name, and a count that started again from 0
 * would make the bound below too low and pass over a real match. 16 bits cannot overflow: normalising
 * lengthens 500 characters to fewer than 65,536 (NFKD at most 18 times, upper case 3, the fold 2).
 */
type Prepared = { name: ScreenedName; words: ReadonlySet<string>; letters: Uint16Array };

const BUCKETS = 64;
function prepare(name: ScreenedName): Prepared {
  const letters = new Uint16Array(BUCKETS);
  for (let i = 0; i < name.joined.length; i++) {
    const bucket = name.joined.charCodeAt(i) % BUCKETS;
    letters[bucket] = (letters[bucket] ?? 0) + 1;
  }
  return { name, words: new Set(name.tokens), letters };
}

/**
 * Whether Jaro can reach `least` for strings of these lengths with at most `common` characters in
 * common: Jaro is at most (common/a + common/b + 1) / 3, since no character is matched twice.
 */
const canReach = (least: number, common: number, a: number, b: number) =>
  a > 0 && b > 0 && (common / a + common / b + 1) / 3 >= least;

function scorePrepared(a: Prepared, b: Prepared, floor: number): number {
  const least = leastJaro(floor);
  // An upper bound on the characters the two names share (characters in one bucket count as the same).
  let common = 0;
  for (let i = 0; i < BUCKETS; i++) common += Math.min(a.letters[i] ?? 0, b.letters[i] ?? 0);
  const spaces = Math.max(0, Math.min(a.name.tokens.length, b.name.tokens.length) - 1);
  let best = overlap(a.words, b.words);
  if (canReach(least, common, a.name.joined.length, b.name.joined.length))
    best = Math.max(best, jaroWinkler(a.name.joined, b.name.joined));
  if (canReach(least, common + spaces, a.name.spaced.length, b.name.spaced.length))
    best = Math.max(best, jaroWinkler(a.name.spaced, b.name.spaced));
  return best;
}

/**
 * The score of two names: the best of Jaro-Winkler with and without spaces, and token-set similarity.
 * With a `floor`, a Jaro-Winkler score that the names' lengths and characters show cannot reach it is
 * not worked out and counts as 0; a score at or above the floor is exact.
 */
export function nameScore(a: ScreenedName, b: ScreenedName, floor = 0): number {
  return scorePrepared(prepare(a), prepare(b), floor);
}

/** The best Jaro-Winkler score of a listed name against each run of words about as long as it. */
function runsScore(name: ScreenedName, listed: ScreenedName, floor: number): number {
  const words = name.tokens.length;
  const wanted = listed.tokens.length;
  let best = 0;
  if (wanted < 2 || words <= wanted + 1) return best;
  for (let size = wanted - 1; size <= wanted + 1; size++)
    for (let start = 0; start + size <= words; start++) {
      const run = name.tokens.slice(start, start + size);
      best = Math.max(
        best,
        jaroWinklerFrom(floor, run.join(" "), listed.spaced),
        jaroWinklerFrom(floor, run.join(""), listed.joined),
      );
    }
  return best;
}

/**
 * The score of a party name against a listed name of two or more words, also trying each run of the
 * party's words that is about as long as the listed name. This finds a listed name, even misspelt, with
 * other words written before or after it ("MESSRS ... HAMBURG BRANCH"). A one-word listed name is not
 * searched for this way: every similar word of every party would be flagged.
 */
export function bestScore(name: ScreenedName, listed: ScreenedName, floor = 0): number {
  const whole = nameScore(name, listed, floor);
  return whole === 1 ? 1 : Math.max(whole, runsScore(name, listed, floor));
}

/** A potential match is a score at or above the threshold. */
export function isPotentialMatch(score: number, threshold: number): boolean {
  return score >= threshold;
}

export type SanctionsMatch = {
  source: SanctionsSource;
  /** The list's identifier of the entry. */
  id: string;
  kind: SanctionsEntry["kind"];
  /** The name or alias on the list that matched, as the list writes it. */
  listedName: string;
  /** 1 for an IMO number match. */
  score: number;
  by: "name" | "imo";
};

type IndexedName = {
  entry: SanctionsEntry;
  listed: string;
  name: ScreenedName;
  prepared: Prepared;
  grams: number;
};

/**
 * How many letter triples two names must have in common to be scored: three tenths of the smaller
 * name's triples, and never fewer than two unless a name has only one.
 */
const SHARED_GRAMS = 0.3;
const neededGrams = (a: number, b: number) => {
  const smaller = Math.min(a, b);
  return smaller < 2 ? 1 : Math.max(2, SHARED_GRAMS * smaller);
};

/** The distinct runs of three letters in a name written without spaces (the name itself if shorter). */
function gramsOf(joined: string): Set<string> {
  const grams = new Set<string>();
  if (joined.length < 3) grams.add(joined);
  for (let i = 0; i + 3 <= joined.length; i++) grams.add(joined.slice(i, i + 3));
  return grams;
}

/** A snapshot ready for screening. */
export type SanctionsList = {
  /** As the report states it: the snapshot's date, marked when the list is a fictional one. */
  readonly listsVersion: string;
  /** The snapshot's date, `YYYY-MM-DD`. */
  readonly snapshotDate: string;
  readonly fictional: boolean;
  readonly threshold: number;
  readonly entries: number;
  /** Every listed name that is a potential match for this name, best first. */
  screen(name: ScreenedName): SanctionsMatch[];
  /** Every listed vessel with this IMO number. */
  screenImo(imo: string): SanctionsMatch[];
  /**
   * Every listed name whose words are all among these words, whatever else is among them. For longer
   * text than a name, such as the quote a name was read from: no fuzzy scoring, so any length is cheap.
   */
  screenWords(words: readonly string[]): SanctionsMatch[];
};

function add<K>(index: Map<K, number[]>, key: K, id: number): void {
  const ids = index.get(key);
  if (ids === undefined) index.set(key, [id]);
  else if (ids[ids.length - 1] !== id) ids.push(id);
}

/** Order of matches: best score first, then by source, entry and name, so the result is deterministic. */
function byScore(a: SanctionsMatch, b: SanctionsMatch): number {
  if (a.score !== b.score) return b.score - a.score;
  const left = `${a.source}\u0000${a.id}\u0000${a.listedName}`;
  const right = `${b.source}\u0000${b.id}\u0000${b.listedName}`;
  return left < right ? -1 : left > right ? 1 : 0;
}

/**
 * Indexes a snapshot. Two inverted indexes keep screening fast on a full list, so that only likely
 * names are scored:
 *  - from each word to the names that have it, which finds reordered names and a listed name inside a
 *    longer one;
 *  - from each run of three letters to the names that have it, which finds names whose every word is
 *    misspelt or whose spaces were moved, where no whole word is shared.
 */
export function buildSanctionsList(
  snapshot: SanctionsSnapshot,
  options: { threshold?: number } = {},
): SanctionsList {
  const threshold = options.threshold ?? DEFAULT_MATCH_THRESHOLD;
  if (!Number.isFinite(threshold) || threshold < 0.5 || threshold > 1)
    throw new RangeError("the sanctions match threshold must be from 0.5 to 1");

  const names: IndexedName[] = [];
  const byToken = new Map<string, number[]>();
  const byGram = new Map<string, number[]>();
  const byImo = new Map<string, SanctionsEntry[]>();
  for (const entry of snapshot.entries) {
    if (entry.imo !== undefined) byImo.set(entry.imo, [...(byImo.get(entry.imo) ?? []), entry]);
    for (const listed of entry.names) {
      const name = normaliseName(listed, { vessel: entry.kind === "vessel" });
      if (name.tokens.length === 0) continue;
      const grams = gramsOf(name.joined);
      const id = names.push({ entry, listed, name, prepared: prepare(name), grams: grams.size }) - 1;
      for (const token of new Set(name.tokens)) add(byToken, token, id);
      for (const gram of grams) add(byGram, gram, id);
    }
  }

  return {
    listsVersion: snapshot.fictional ? `fictional-${snapshot.listsVersion}` : snapshot.listsVersion,
    snapshotDate: snapshot.listsVersion,
    fictional: snapshot.fictional,
    threshold,
    entries: snapshot.entries.length,
    screen(name) {
      if (name.tokens.length === 0) return [];
      const candidates = new Set<number>();
      for (const token of name.tokens) for (const id of byToken.get(token) ?? []) candidates.add(id);
      const grams = gramsOf(name.joined);
      const shared = new Map<number, number>();
      for (const gram of grams)
        for (const id of byGram.get(gram) ?? []) shared.set(id, (shared.get(id) ?? 0) + 1);
      for (const [id, count] of shared)
        if (count >= neededGrams(grams.size, names[id]?.grams ?? 1)) candidates.add(id);
      const query = prepare(name);
      const best = new Map<string, SanctionsMatch>();
      for (const id of candidates) {
        const candidate = names[id];
        if (candidate === undefined) continue;
        const whole = scorePrepared(query, candidate.prepared, threshold);
        const score = whole === 1 ? 1 : Math.max(whole, runsScore(name, candidate.name, threshold));
        if (!isPotentialMatch(score, threshold)) continue;
        const { source, id: entryId, kind } = candidate.entry;
        const key = `${source}\u0000${entryId}`;
        const match: SanctionsMatch = {
          source,
          id: entryId,
          kind,
          listedName: candidate.listed,
          score,
          by: "name",
        };
        const known = best.get(key);
        if (known === undefined || byScore(match, known) < 0) best.set(key, match);
      }
      return [...best.values()].sort(byScore);
    },
    screenWords(words) {
      const present = new Set(words);
      const best = new Map<string, SanctionsMatch>();
      for (const word of present)
        for (const id of byToken.get(word) ?? []) {
          const candidate = names[id];
          if (candidate === undefined || !candidate.name.tokens.every((token) => present.has(token)))
            continue;
          const { source, id: entryId, kind } = candidate.entry;
          const key = `${source}\u0000${entryId}`;
          const match: SanctionsMatch = {
            source,
            id: entryId,
            kind,
            listedName: candidate.listed,
            score: 1,
            by: "name",
          };
          const known = best.get(key);
          if (known === undefined || byScore(match, known) < 0) best.set(key, match);
        }
      return [...best.values()].sort(byScore);
    },
    screenImo(imo) {
      return (byImo.get(imo) ?? [])
        .map((entry): SanctionsMatch => ({
          source: entry.source,
          id: entry.id,
          kind: entry.kind,
          listedName: entry.names[0] ?? "",
          score: 1,
          by: "imo",
        }))
        .sort(byScore);
    },
  };
}
