import type { RegistryDatum } from "../chain/registry-datum";

/*
 * A change to the consortium registry, as the admin prepares it (issue #57).
 *
 * The draft is checked here with the rules of the `registry` validator (DESIGN §5.2,
 * `datum_valid` in contracts/cardano/lib/clearshade/registry_rules.ak): the threshold is at least
 * 1 and at most the number of admins, and no admin key, bank key, carrier key or carrier code
 * appears twice. Two rules are added off-chain, as `registryDatumProblems` in packages/cardano
 * adds them: a key hash is 28 bytes, and a carrier code is 1 to 16 upper-case letters or digits.
 *
 * This is a convenience, not a control: the platform checks the datum again when it builds the
 * transaction, and the validator checks it on Cardano.
 */

export const KEY_HASH = /^[0-9a-f]{56}$/;
/** Upper-case letters and digits: the carrier code goes into the Midnight shipment key. */
export const CARRIER_CODE = /^[A-Z0-9]{1,16}$/;

type Row = {
  /** A key hash as typed. */
  key: string;
  /** True for a row that is in the registry on Cardano now. Its key cannot be edited, only removed. */
  existing: boolean;
  /** An existing row marked to be left out of the new registry. */
  removed: boolean;
};
export type KeyRow = Row;
export type CarrierRow = Row & { code: string };

export type Draft = {
  carriers: CarrierRow[];
  banks: KeyRow[];
  admins: KeyRow[];
  /** As typed: a whole number. */
  threshold: string;
};

const textOf = (hex: string) => {
  let text = "";
  for (let i = 0; i < hex.length; i += 2)
    text += String.fromCharCode(Number.parseInt(hex.slice(i, i + 2), 16));
  return text;
};
const hexOf = (text: string) =>
  [...text].map((character) => character.charCodeAt(0).toString(16).padStart(2, "0")).join("");

/** The registry as it is, as a draft that changes nothing yet. */
export function draftFrom(datum: RegistryDatum): Draft {
  const existing = (key: string): KeyRow => ({ key, existing: true, removed: false });
  return {
    // A code that is not plain text is written as its bytes, which the rules below then refuse.
    carriers: datum.carriers.map((carrier) => ({
      ...existing(carrier.key),
      code: carrier.code ?? `0x${carrier.codeHex}`,
    })),
    banks: datum.banks.map(existing),
    admins: datum.admins.map(existing),
    threshold: String(datum.threshold),
  };
}

/** A key hash as it is stored: without the spaces a paste brings, in lower case. */
export const cleanKey = (key: string) => key.trim().toLowerCase();
const cleanCode = (code: string) => code.trim();

const kept = <T extends Row>(rows: T[]) => rows.filter((row) => !row.removed);

/** Whether the threshold as typed is a whole number written in digits only. */
const wholeNumber = (text: string) => /^\d{1,9}$/.test(text.trim());

/**
 * What is wrong with the draft, by field: `threshold`, `carriers.0.key`, `carriers.0.code`,
 * `banks.2`, `admins.1`. The number is the row's place in the draft, removed rows included. An
 * empty answer means the draft can be built.
 */
export function draftProblems(draft: Draft): Record<string, string> {
  const problems: Record<string, string> = {};

  const keys = (list: "carriers" | "banks" | "admins", what: string) => {
    const seen = new Set<string>();
    draft[list].forEach((row, index) => {
      if (row.removed) return;
      const field = list === "carriers" ? `carriers.${index}.key` : `${list}.${index}`;
      const key = cleanKey(row.key);
      if (!KEY_HASH.test(key)) problems[field] = "A key hash is 56 hexadecimal characters (28 bytes).";
      else if (seen.has(key)) problems[field] = `This key is already among the ${what}.`;
      seen.add(key);
    });
  };
  keys("carriers", "carriers");
  keys("banks", "banks");
  keys("admins", "admins");

  const codes = new Set<string>();
  draft.carriers.forEach((row, index) => {
    if (row.removed) return;
    const code = cleanCode(row.code);
    if (!CARRIER_CODE.test(code))
      problems[`carriers.${index}.code`] = "A carrier code is 1 to 16 upper-case letters or digits.";
    else if (codes.has(code)) problems[`carriers.${index}.code`] = "Another carrier already has this code.";
    codes.add(code);
  });

  const admins = kept(draft.admins).length;
  if (!wholeNumber(draft.threshold)) problems.threshold = "The threshold is a whole number.";
  else {
    const threshold = Number(draft.threshold.trim());
    if (threshold < 1) problems.threshold = "The threshold must be at least 1.";
    else if (threshold > admins)
      problems.threshold =
        admins === 1
          ? `The threshold is ${threshold}, but there is only 1 admin.`
          : `The threshold is ${threshold}, but there are only ${admins} admins.`;
  }
  return problems;
}

/**
 * The registry the draft asks for. Call it only for a draft without problems: a draft with
 * problems gives a datum the validator would refuse.
 */
export function datumOf(draft: Draft, version: number): RegistryDatum {
  return {
    version,
    carriers: kept(draft.carriers).map((row) => {
      const code = cleanCode(row.code);
      return { key: cleanKey(row.key), codeHex: hexOf(code), code };
    }),
    banks: kept(draft.banks).map((row) => cleanKey(row.key)),
    admins: kept(draft.admins).map((row) => cleanKey(row.key)),
    threshold: Number(draft.threshold.trim()),
  };
}

/** The datum in the form `pnpm registry:update --datum <file>` reads, and the platform's build call takes. */
export type DatumFile = {
  version: number;
  carriers: { keyHash: string; code: string }[];
  banks: string[];
  admins: string[];
  threshold: number;
};

export function datumFile(datum: RegistryDatum): DatumFile {
  return {
    version: datum.version,
    carriers: datum.carriers.map((carrier) => ({
      keyHash: carrier.key,
      code: carrier.code ?? textOf(carrier.codeHex),
    })),
    banks: [...datum.banks],
    admins: [...datum.admins],
    threshold: datum.threshold,
  };
}

const unique = (values: string[]) => new Set(values).size === values.length;

/**
 * Whether a datum read from a transaction or a request keeps the rules above: the validator's
 * (threshold within the admins, nothing twice) and the two off-chain ones (key hashes of 28 bytes,
 * carrier codes of upper-case letters and digits).
 */
export function keepsRegistryRules(datum: RegistryDatum): boolean {
  const keys = [...datum.admins, ...datum.banks, ...datum.carriers.map((carrier) => carrier.key)];
  return (
    Number.isSafeInteger(datum.threshold) &&
    datum.threshold >= 1 &&
    datum.threshold <= datum.admins.length &&
    keys.every((key) => KEY_HASH.test(key)) &&
    datum.carriers.every((carrier) => carrier.code !== null && CARRIER_CODE.test(carrier.code)) &&
    unique(datum.admins) &&
    unique(datum.banks) &&
    unique(datum.carriers.map((carrier) => carrier.key)) &&
    unique(datum.carriers.map((carrier) => carrier.codeHex))
  );
}

/* What a change does */

export type RegistryDiff = {
  carriers: {
    added: { key: string; code: string }[];
    removed: { key: string; code: string }[];
    /** A carrier that stays under another code. */
    recoded: { key: string; from: string; to: string }[];
  };
  banks: { added: string[]; removed: string[] };
  admins: { added: string[]; removed: string[] };
  /** Null when the threshold stays. */
  threshold: { from: number; to: number } | null;
  /** True when the two registries say the same. The order of a list is not a change. */
  empty: boolean;
};

const codeOf = (carrier: RegistryDatum["carriers"][number]) => carrier.code ?? `0x${carrier.codeHex}`;
const without = (values: string[], others: string[]) => values.filter((value) => !others.includes(value));

/** What `next` changes in `current`. */
export function diffRegistry(current: RegistryDatum, next: RegistryDatum): RegistryDiff {
  const before = new Map(current.carriers.map((carrier) => [carrier.key, carrier]));
  const after = new Map(next.carriers.map((carrier) => [carrier.key, carrier]));
  const entry = (carrier: RegistryDatum["carriers"][number]) => ({ key: carrier.key, code: codeOf(carrier) });

  const carriers = {
    added: next.carriers.filter((carrier) => !before.has(carrier.key)).map(entry),
    removed: current.carriers.filter((carrier) => !after.has(carrier.key)).map(entry),
    recoded: next.carriers.flatMap((carrier) => {
      const was = before.get(carrier.key);
      return was && was.codeHex !== carrier.codeHex
        ? [{ key: carrier.key, from: codeOf(was), to: codeOf(carrier) }]
        : [];
    }),
  };
  const banks = { added: without(next.banks, current.banks), removed: without(current.banks, next.banks) };
  const admins = {
    added: without(next.admins, current.admins),
    removed: without(current.admins, next.admins),
  };
  const threshold =
    current.threshold === next.threshold ? null : { from: current.threshold, to: next.threshold };

  const changes =
    carriers.added.length +
    carriers.removed.length +
    carriers.recoded.length +
    banks.added.length +
    banks.removed.length +
    admins.added.length +
    admins.removed.length;
  return { carriers, banks, admins, threshold, empty: changes === 0 && threshold === null };
}

export type RegistryWarning = {
  code:
    | "carrier-removed"
    | "carrier-recoded"
    | "bank-removed"
    | "threshold-lowered"
    | "threshold-all"
    | "admin-removed"
    | "admin-added";
  message: string;
};

const many = (count: number, one: string, more: string) => (count === 1 ? one : more);

/**
 * What a change will do beyond the registry itself (issue #57, DESIGN §5.2 to §5.4). Each is
 * something the validator allows and an admin should still know before signing.
 */
export function warningsOf(next: RegistryDatum, diff: RegistryDiff): RegistryWarning[] {
  const warnings: RegistryWarning[] = [];
  const { carriers, banks, admins, threshold } = diff;

  if (carriers.removed.length > 0)
    warnings.push({
      code: "carrier-removed",
      message: `${many(carriers.removed.length, "The removed carrier", "The removed carriers")} can issue no new title. Titles already issued stay valid: they can still be transferred, pledged, sold and surrendered.`,
    });
  if (carriers.recoded.length > 0)
    warnings.push({
      code: "carrier-recoded",
      message:
        "A carrier’s code goes into the shipment key that banks check on Midnight. Under a new code, a bill of this carrier that is already financed would not be found by the double-financing check.",
    });
  if (banks.removed.length > 0)
    warnings.push({
      code: "bank-removed",
      message: `${many(banks.removed.length, "The removed bank", "The removed banks")} can mint no more tUSD-D. A bank-settled sale that names ${many(banks.removed.length, "it", "one of them")} as the buyer’s bank can no longer be released: the title contract requires the buyer’s bank to be in the registry at that moment.`,
    });
  if (threshold && threshold.to < threshold.from)
    warnings.push({
      code: "threshold-lowered",
      message: `Fewer admins will be needed to change the registry: ${threshold.to} instead of ${threshold.from}. This weakens the consortium’s control over who is a member.`,
    });
  // Not a warning when nothing about the admins or the threshold changes: it was so before.
  if (
    next.threshold === next.admins.length &&
    next.admins.length > 1 &&
    (threshold !== null || admins.added.length > 0 || admins.removed.length > 0)
  )
    warnings.push({
      code: "threshold-all",
      message: `Every one of the ${next.admins.length} admins will have to sign each later change. If one key is lost, the registry can never be changed again.`,
    });
  if (admins.removed.length > 0)
    warnings.push({
      code: "admin-removed",
      message: `${many(admins.removed.length, "The removed admin key", "The removed admin keys")} can sign no later change. This change itself is signed by the admins of the registry as it is now.`,
    });
  if (admins.added.length > 0)
    warnings.push({
      code: "admin-added",
      message: `Check ${many(admins.added.length, "the new admin key", "each new admin key")} with its holder before signing. A key nobody holds counts toward the number of admins but can never sign.`,
    });
  return warnings;
}
