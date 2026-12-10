/*
 * The on-chain data as TypeScript values (DESIGN §5.2 and §5.4): the types of
 * contracts/cardano/lib/clearshade/types.ak and redeemers.ak, with camelCase names.
 *
 *   - Bytes are lower-case hexadecimal strings: 56 characters for a key hash or a policy ID,
 *     64 for a hash, a commitment or a transaction ID.
 *   - Amounts, times and the title's version are `bigint`: a Plutus integer has no upper limit,
 *     and a JavaScript number loses whole units above 2^53.
 *   - Three small counters are `number`, which is what the tools around them take: an output
 *     index (Mesh and the deployment file), and the registry's `version` and `threshold` (the
 *     registry file that `pnpm registry:update` reads). The codecs refuse a value a number cannot
 *     hold exactly, so nothing is ever rounded.
 *   - A type with several constructors has a `kind` naming the constructor.
 *
 * Nothing here imports anything: the types are safe in a browser.
 */

/** A reference to a transaction output. */
export type OutputReference = {
  /** The transaction ID: 32 bytes. */
  txHash: string;
  outputIndex: number;
};

export type RegistryCarrier = {
  /** The carrier's Cardano key hash: 28 bytes in hexadecimal. */
  keyHash: string;
  /** The carrier code (SCAC or registry code): upper-case text such as "DEMO". */
  code: string;
};

/** The datum of the registry UTxO (DESIGN §5.2). */
export type RegistryDatum = {
  version: number;
  carriers: RegistryCarrier[];
  banks: string[];
  admins: string[];
  /** Admin signatures needed to update. */
  threshold: number;
};

export type Pledge = {
  /** A one-time key hash for this loan, not the bank's known key. */
  lender: string;
  /** Links to the Midnight claim: 32 bytes. */
  claimCommitment: string;
  /** Hash of the AI report the lender relied on: 32 bytes. */
  reportHash: string;
  /** POSIX milliseconds; the lender may enforce after this. */
  enforceableAfter: bigint;
};

export type Settlement =
  /** Mode B: tUSD-D base units, public by design. */
  | { kind: "AtomicSwap"; price: bigint; lenderAmount: bigint }
  /** Mode A: only a salted hash of the sale terms. */
  | { kind: "BankConfirmed"; buyerBank: string; termsHash: string };

export type SaleTerms = {
  buyer: string;
  /** POSIX milliseconds. */
  expiresAt: bigint;
  settlement: Settlement;
};

export type TitleStatus =
  | { kind: "Active" }
  | { kind: "Pledged"; pledge: Pledge }
  | { kind: "Listed"; pledge: Pledge | null; terms: SaleTerms };

/** The datum of a title UTxO (DESIGN §5.4). */
export type TitleDatum = {
  /** Always 1. */
  version: bigint;
  /** The issuing carrier's key hash. */
  carrier: string;
  blCommitment: string;
  docCommitment: string;
  /** The current holder's key hash. */
  holder: string;
  status: TitleStatus;
};

/** Mint redeemer of the registry policy. */
export type RegistryMint = { kind: "Bootstrap" };

/** Spend redeemer of the registry UTxO. */
export type RegistryAction = { kind: "Update" };

/** Mint redeemer of the title policy. */
export type TitleMint = { kind: "Issue"; seed: OutputReference } | { kind: "Retire" };

/** Spend redeemer of a title UTxO. */
export type TitleAction =
  | { kind: "Transfer"; newHolder: string }
  | { kind: "Pledge"; pledge: Pledge }
  | { kind: "ReleasePledge" }
  | { kind: "Enforce"; newHolder: string }
  | { kind: "List"; terms: SaleTerms }
  | { kind: "CancelListing" }
  | { kind: "Buy" }
  /** `paymentRef` is the hash of the bank payment reference: 32 bytes. */
  | { kind: "ConfirmRelease"; paymentRef: string }
  | { kind: "Surrender" };
