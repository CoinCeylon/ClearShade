import {
  encodeTitleAction,
  encodeTitleDatum,
  lowerSlotAtOrAfter,
  toCbor,
  type Pledge,
  type SaleTerms,
  type TitleAction,
  type TitleDatum,
} from "@clearshade/cardano/codecs";
import { describe, expect, it } from "vitest";

import { refKey, type ChainUtxo } from "../src/chain/reader.js";
import {
  checkTokenMoveTx,
  REFUSALS,
  type PolicyVerdict,
  type RefusalCode,
} from "../src/policy/signing-policy.js";
import {
  checkCancelListingTx,
  checkConfirmReleaseTx,
  checkEnforceTx,
  checkListTx,
  checkReleasePledgeTx,
  pledgeOn,
} from "../src/policy/title-actions.js";
import {
  ACTIVE_DATUM,
  burnTxModel,
  COLLATERAL_REF,
  DEPOSIT_SCRIPT_REF,
  DEPOSIT_UNIT,
  encodeTx,
  HOLDER,
  IMPORTER_ADDRESS,
  LENDER,
  mintTxModel,
  NOW_MS,
  PLEDGE,
  REGISTRY_REF,
  SLOT_CONFIG,
  slotAt,
  spendFacts,
  SPONSOR_ADDRESS,
  SPONSOR_REF,
  STRANGER_ADDRESS,
  titleTxModel,
  titleUtxo,
  type TxModel,
} from "./pledge-fixture.js";

/* TEST VALUES: fixed key hashes and hashes, written here. */
const BUYER = "b0".repeat(28);
const BUYER_BANK = "bc".repeat(28);
const NEW_HOLDER = "e0".repeat(28);
const TERMS_HASH = "7e".repeat(32);
const PAYMENT_REF = "9a".repeat(32);
const EXPIRES_AT = BigInt(NOW_MS + 86_400_000);

/** A pledge whose enforcement date has passed at NOW_MS. */
const DUE: Pledge = { ...PLEDGE, enforceableAfter: BigInt(NOW_MS - 3_600_000) };
const SWAP: SaleTerms = {
  buyer: BUYER,
  expiresAt: EXPIRES_AT,
  settlement: { kind: "AtomicSwap", price: 5_000_000n, lenderAmount: 3_000_000n },
};
const CONFIRMED: SaleTerms = {
  buyer: BUYER,
  expiresAt: EXPIRES_AT,
  settlement: { kind: "BankConfirmed", buyerBank: BUYER_BANK, termsHash: TERMS_HASH },
};

const withStatus = (status: TitleDatum["status"], holder = HOLDER): TitleDatum => ({
  ...ACTIVE_DATUM,
  holder,
  status,
});
const PLEDGED = withStatus({ kind: "Pledged", pledge: PLEDGE });
const PLEDGED_DUE = withStatus({ kind: "Pledged", pledge: DUE });
const LISTED_SWAP = withStatus({ kind: "Listed", pledge: PLEDGE, terms: SWAP });
const LISTED_CONFIRMED = withStatus({ kind: "Listed", pledge: PLEDGE, terms: CONFIRMED });
const LISTED_FREE = withStatus({ kind: "Listed", pledge: null, terms: CONFIRMED });

const cbor = (datum: TitleDatum) => toCbor(encodeTitleDatum(datum));
const redeemer = (action: TitleAction) => toCbor(encodeTitleAction(action));

/** Every refusal code a test in this file produced. */
const produced = new Set<RefusalCode>();
const codes = (verdict: PolicyVerdict): RefusalCode[] => {
  const found = verdict.ok ? [] : verdict.reasons.map((reason) => reason.code).sort();
  for (const code of found) produced.add(code);
  return found;
};

/** A correct transaction for an action on a title that starts as `before`. */
function action(before: TitleDatum, after: TitleDatum, what: TitleAction, signers: string[], start?: number) {
  const title = titleUtxo(before);
  const model = titleTxModel({
    title,
    datumAfter: cbor(after),
    redeemer: redeemer(what),
    signers,
    nowMs: NOW_MS,
    ...(start === undefined ? {} : { validityStart: start }),
  });
  return { title, model, facts: spendFacts(title) };
}

describe("checkListTx", () => {
  const list = (terms: SaleTerms = SWAP, before: TitleDatum = PLEDGED) =>
    action(
      before,
      withStatus({ kind: "Listed", pledge: pledgeOn(before.status), terms }),
      { kind: "List", terms },
      [HOLDER, LENDER],
    );
  const check = (
    model: TxModel,
    fixture: ReturnType<typeof list>,
    terms: SaleTerms = SWAP,
    lender = LENDER,
  ) => checkListTx(encodeTx(model), { ...fixture.facts, lender, terms });

  it("accepts a listing with the pledge unchanged and exactly the approved terms, in both modes", () => {
    for (const terms of [SWAP, CONFIRMED]) {
      const fixture = list(terms);
      expect(check(fixture.model, fixture, terms)).toMatchObject({ ok: true, ttlSlot: fixture.model.ttl });
    }
  });

  it("refuses terms other than the approved ones: another share, price, buyer, expiry or hash", () => {
    const others: SaleTerms[] = [
      { ...SWAP, settlement: { kind: "AtomicSwap", price: 5_000_000n, lenderAmount: 1n } },
      { ...SWAP, settlement: { kind: "AtomicSwap", price: 4_000_000n, lenderAmount: 3_000_000n } },
      { ...SWAP, buyer: "0d".repeat(28) },
      { ...SWAP, expiresAt: EXPIRES_AT + 1n },
      CONFIRMED,
    ];
    for (const offered of others) {
      const fixture = list(offered);
      expect(codes(check(fixture.model, fixture, SWAP))).toEqual(["datum_bytes_differ", "wrong_redeemer"]);
    }
  });

  it("refuses a listing that drops or changes the pledge", () => {
    const fixture = list();
    const dropped = { ...fixture.model };
    dropped.outputs = [
      {
        ...fixture.model.outputs[0]!,
        datum: cbor(withStatus({ kind: "Listed", pledge: null, terms: SWAP })),
      },
      fixture.model.outputs[1]!,
    ];
    expect(codes(check(dropped, fixture))).toEqual(["datum_bytes_differ"]);
    const other = { ...fixture.model };
    other.outputs = [
      {
        ...fixture.model.outputs[0]!,
        datum: cbor(
          withStatus({ kind: "Listed", pledge: { ...PLEDGE, lender: "0d".repeat(28) }, terms: SWAP }),
        ),
      },
      fixture.model.outputs[1]!,
    ];
    expect(codes(check(other, fixture))).toEqual(["datum_bytes_differ"]);
  });

  it("refuses when the title is not pledged to this loan's key", () => {
    for (const before of [
      ACTIVE_DATUM,
      LISTED_SWAP,
      withStatus({ kind: "Pledged", pledge: { ...PLEDGE, lender: "0d".repeat(28) } }),
    ]) {
      const title = titleUtxo(before);
      const fixture = list();
      const verdict = checkListTx(encodeTx(fixture.model), {
        ...spendFacts(title),
        lender: LENDER,
        terms: SWAP,
      });
      expect(codes(verdict)).toContain("wrong_title_status");
    }
  });

  it("refuses a listing that could still be signed into the chain after the terms expire", () => {
    const soon: SaleTerms = { ...SWAP, expiresAt: BigInt(NOW_MS + 5 * 60_000) };
    const fixture = list(soon);
    // The transaction is valid for 9 minutes; the terms expire in 5.
    expect(codes(check(fixture.model, fixture, soon))).toEqual(["valid_past_expiry"]);
    fixture.model.ttl = slotAt(NOW_MS + 4 * 60_000);
    expect(check(fixture.model, fixture, soon).ok).toBe(true);
    // Ending exactly at the expiry is not before it.
    fixture.model.ttl = slotAt(NOW_MS + 5 * 60_000);
    expect(codes(check(fixture.model, fixture, soon))).toEqual(["valid_past_expiry"]);
  });

  it("refuses other signers than the holder and the lender, a payment, a mint, and no upper bound", () => {
    const signers = list();
    signers.model.requiredSigners = [LENDER];
    expect(codes(check(signers.model, signers))).toEqual(["wrong_required_signers"]);
    const paid = list();
    paid.model.outputs.push({ address: STRANGER_ADDRESS, lovelace: 1_000_000n });
    expect(codes(check(paid.model, paid))).toEqual(["extra_payment_output"]);
    const minted = list();
    minted.model.mint = new Map([[DEPOSIT_UNIT, 1n]]);
    expect(codes(check(minted.model, minted))).toEqual(["mint_present"]);
    const open = list();
    open.model.ttl = undefined;
    expect(codes(check(open.model, open))).toEqual(["missing_upper_bound"]);
  });
});

describe("checkCancelListingTx", () => {
  const cancel = (before: TitleDatum = LISTED_SWAP) =>
    action(before, PLEDGED, { kind: "CancelListing" }, [LENDER]);
  const check = (model: TxModel, fixture: ReturnType<typeof cancel>) =>
    checkCancelListingTx(encodeTx(model), { ...fixture.facts, lender: LENDER });

  it("accepts a cancel that restores Pledged with the same pledge, signed by the lender alone", () => {
    for (const before of [LISTED_SWAP, LISTED_CONFIRMED]) {
      const fixture = cancel(before);
      expect(check(fixture.model, fixture).ok).toBe(true);
    }
  });

  it("refuses a cancel that clears the pledge, changes it, or moves the title", () => {
    for (const after of [
      ACTIVE_DATUM,
      withStatus({ kind: "Pledged", pledge: { ...PLEDGE, lender: "0d".repeat(28) } }),
      withStatus({ kind: "Pledged", pledge: { ...PLEDGE, enforceableAfter: 0n } }),
      withStatus({ kind: "Pledged", pledge: PLEDGE }, "0d".repeat(28)),
    ]) {
      const fixture = action(LISTED_SWAP, after, { kind: "CancelListing" }, [LENDER]);
      expect(codes(check(fixture.model, fixture))).toEqual(["datum_bytes_differ"]);
    }
  });

  it("refuses another redeemer, and a title that is not listed with this loan's pledge", () => {
    const transfer = action(LISTED_SWAP, PLEDGED, { kind: "Transfer", newHolder: "0d".repeat(28) }, [LENDER]);
    expect(codes(check(transfer.model, transfer))).toEqual(["wrong_redeemer"]);
    for (const before of [PLEDGED, LISTED_FREE, ACTIVE_DATUM]) {
      const fixture = cancel(before);
      expect(codes(check(fixture.model, fixture))).toContain("wrong_title_status");
    }
  });

  it("refuses the holder as a signer beside the lender: the bank signs for itself alone", () => {
    const fixture = cancel();
    fixture.model.requiredSigners = [LENDER, HOLDER];
    expect(codes(check(fixture.model, fixture))).toEqual(["wrong_required_signers"]);
  });
});

describe("checkConfirmReleaseTx", () => {
  const release = (before: TitleDatum = LISTED_CONFIRMED, ref = PAYMENT_REF) =>
    action(before, withStatus({ kind: "Active" }, BUYER), { kind: "ConfirmRelease", paymentRef: ref }, [
      BUYER_BANK,
      HOLDER,
      ...(pledgeOn(before.status) ? [LENDER] : []),
    ]);
  const asBank = { as: "buyer_bank", bankKeyHash: BUYER_BANK, paymentRef: PAYMENT_REF } as const;
  const asLender = { as: "lender", lender: LENDER } as const;
  const check = (
    model: TxModel,
    fixture: ReturnType<typeof release>,
    signer: typeof asBank | typeof asLender = asBank,
    termsHash = TERMS_HASH,
  ) => checkConfirmReleaseTx(encodeTx(model), { ...fixture.facts, signer, termsHash });

  it("accepts the release for the importer's bank and for the lender", () => {
    const fixture = release();
    expect(check(fixture.model, fixture, asBank).ok).toBe(true);
    expect(check(fixture.model, fixture, asLender).ok).toBe(true);
    // A title with no pledge needs no lender: the importer's bank and the holder sign.
    const free = release(LISTED_FREE);
    expect(check(free.model, free, asBank).ok).toBe(true);
  });

  it("confirm_release_refuses_wrong_terms_hash", () => {
    const fixture = release();
    // The listing on the chain carries another hash than the terms this bank holds.
    for (const signer of [asBank, asLender])
      expect(codes(check(fixture.model, fixture, signer, "0f".repeat(32)))).toEqual(["wrong_title_status"]);
  });

  it("refuses for a bank that is not the listing's importer's bank, and a lender whose pledge it is not", () => {
    const fixture = release();
    expect(codes(check(fixture.model, fixture, { ...asBank, bankKeyHash: "0d".repeat(28) }))).toEqual([
      "wrong_title_status",
    ]);
    expect(codes(check(fixture.model, fixture, { as: "lender", lender: "0d".repeat(28) }))).toEqual([
      "wrong_title_status",
    ]);
    // An atomic-swap listing is not released by a bank at all.
    const swap = action(
      LISTED_SWAP,
      withStatus({ kind: "Active" }, BUYER),
      { kind: "ConfirmRelease", paymentRef: PAYMENT_REF },
      [BUYER_BANK, HOLDER, LENDER],
    );
    expect(codes(check(swap.model, swap))).toContain("wrong_title_status");
  });

  it("refuses a release to anyone but the buyer, or one that leaves a status behind", () => {
    for (const after of [
      withStatus({ kind: "Active" }, "0d".repeat(28)),
      withStatus({ kind: "Active" }),
      PLEDGED,
    ]) {
      const fixture = action(LISTED_CONFIRMED, after, { kind: "ConfirmRelease", paymentRef: PAYMENT_REF }, [
        BUYER_BANK,
        HOLDER,
        LENDER,
      ]);
      expect(codes(check(fixture.model, fixture))).toEqual(["datum_bytes_differ"]);
    }
  });

  it("the importer's bank refuses another payment reference than its own; the lender takes any well-formed one", () => {
    const other = release(LISTED_CONFIRMED, "0b".repeat(32));
    expect(codes(check(other.model, other, asBank))).toEqual(["wrong_redeemer"]);
    expect(check(other.model, other, asLender).ok).toBe(true);
    // Not a ConfirmRelease at all, or not canonical bytes: refused for the lender too.
    const buy = action(LISTED_CONFIRMED, withStatus({ kind: "Active" }, BUYER), { kind: "Buy" }, [
      BUYER_BANK,
      HOLDER,
      LENDER,
    ]);
    expect(codes(check(buy.model, buy, asLender))).toEqual(["wrong_redeemer"]);
    const junk = release();
    junk.model.redeemers = [{ tag: 0, index: junk.model.redeemers[0]?.index ?? 0, data: "d87980" }];
    expect(codes(check(junk.model, junk, asLender))).toEqual(["wrong_redeemer"]);
  });

  it("needs the importer's bank, the holder and the lender to sign, and to end before the listing expires", () => {
    const missing = release();
    missing.model.requiredSigners = [BUYER_BANK, HOLDER];
    expect(codes(check(missing.model, missing))).toEqual(["wrong_required_signers"]);
    const late = action(
      withStatus({
        kind: "Listed",
        pledge: PLEDGE,
        terms: { ...CONFIRMED, expiresAt: BigInt(NOW_MS + 60_000) },
      }),
      withStatus({ kind: "Active" }, BUYER),
      { kind: "ConfirmRelease", paymentRef: PAYMENT_REF },
      [BUYER_BANK, HOLDER, LENDER],
    );
    expect(codes(check(late.model, late))).toEqual(["valid_past_expiry"]);
  });
});

describe("checkEnforceTx", () => {
  const start = lowerSlotAtOrAfter(DUE.enforceableAfter, SLOT_CONFIG);
  const enforce = (before: TitleDatum = PLEDGED_DUE, from: number = start) =>
    action(
      before,
      withStatus({ kind: "Active" }, NEW_HOLDER),
      { kind: "Enforce", newHolder: NEW_HOLDER },
      [LENDER],
      from,
    );
  const check = (model: TxModel, fixture: ReturnType<typeof enforce>, newHolder = NEW_HOLDER) =>
    checkEnforceTx(encodeTx(model), { ...fixture.facts, lender: LENDER, newHolder });

  it("accepts an Enforce to the key the bank chose, valid only from the enforcement date", () => {
    const fixture = enforce();
    expect(check(fixture.model, fixture).ok).toBe(true);
    // A later start is fine too.
    const later = enforce(PLEDGED_DUE, start + 600);
    expect(check(later.model, later).ok).toBe(true);
  });

  it("refuses a transaction that could be valid before the enforcement date, or has no lower bound", () => {
    const early = enforce(PLEDGED_DUE, start - 1);
    expect(codes(check(early.model, early))).toEqual(["starts_before_enforceable_after"]);
    const open = enforce();
    delete open.model.validityStart;
    expect(codes(check(open.model, open))).toEqual(["starts_before_enforceable_after"]);
    // The pledge is not due yet, whatever bound the transaction carries.
    const notDue = action(
      PLEDGED,
      withStatus({ kind: "Active" }, NEW_HOLDER),
      { kind: "Enforce", newHolder: NEW_HOLDER },
      [LENDER],
      start,
    );
    expect(codes(check(notDue.model, notDue))).toEqual(["starts_before_enforceable_after"]);
  });

  it("refuses another new holder, in the datum or in the redeemer", () => {
    const fixture = enforce();
    expect(codes(check(fixture.model, fixture, "0d".repeat(28)))).toEqual([
      "datum_bytes_differ",
      "wrong_redeemer",
    ]);
  });

  it("refuses a listed title (the listing is cancelled first), an unpledged one, and another lender's", () => {
    for (const before of [
      withStatus({ kind: "Listed", pledge: DUE, terms: SWAP }),
      ACTIVE_DATUM,
      withStatus({ kind: "Pledged", pledge: { ...DUE, lender: "0d".repeat(28) } }),
    ]) {
      const fixture = enforce(before);
      expect(codes(check(fixture.model, fixture))).toContain("wrong_title_status");
    }
  });

  it("refuses the holder as a signer: the lender alone enforces", () => {
    const fixture = enforce();
    fixture.model.requiredSigners = [LENDER, HOLDER];
    expect(codes(check(fixture.model, fixture))).toEqual(["wrong_required_signers"]);
  });
});

describe("checkReleasePledgeTx", () => {
  const releasePledge = (before: TitleDatum = PLEDGED) =>
    action(before, ACTIVE_DATUM, { kind: "ReleasePledge" }, [LENDER]);
  const check = (model: TxModel, fixture: ReturnType<typeof releasePledge>) =>
    checkReleasePledgeTx(encodeTx(model), { ...fixture.facts, lender: LENDER });

  it("accepts a release back to Active with the same holder", () => {
    const fixture = releasePledge();
    expect(check(fixture.model, fixture).ok).toBe(true);
  });

  it("refuses a release that also moves the title, another redeemer, and a title not pledged to this key", () => {
    const moved = action(
      PLEDGED,
      withStatus({ kind: "Active" }, "0d".repeat(28)),
      { kind: "ReleasePledge" },
      [LENDER],
    );
    expect(codes(check(moved.model, moved))).toEqual(["datum_bytes_differ"]);
    const enforce = action(PLEDGED, ACTIVE_DATUM, { kind: "Enforce", newHolder: HOLDER }, [LENDER]);
    expect(codes(check(enforce.model, enforce))).toEqual(["wrong_redeemer"]);
    for (const before of [ACTIVE_DATUM, LISTED_SWAP]) {
      const fixture = releasePledge(before);
      expect(codes(check(fixture.model, fixture))).toContain("wrong_title_status");
    }
  });
});

describe("every title action", () => {
  it("is refused for the same things as the Pledge: a foreign input, another network, metadata, a long window", () => {
    const fixture = action(LISTED_SWAP, PLEDGED, { kind: "CancelListing" }, [LENDER]);
    const refused = (change: (model: TxModel) => void) => {
      const model = structuredClone(fixture.model);
      change(model);
      return codes(checkCancelListingTx(encodeTx(model), { ...fixture.facts, lender: LENDER }));
    };
    expect(refused((model) => model.inputs.push({ txHash: "88".repeat(32), outputIndex: 0 }))).toEqual([
      "unknown_input",
    ]);
    expect(refused((model) => (model.networkId = 1))).toEqual(["wrong_network"]);
    expect(refused((model) => (model.metadata = true))).toEqual(["metadata_present"]);
    expect(refused((model) => (model.ttl = slotAt(NOW_MS + 3_600_000)))).toEqual(["validity_too_long"]);
    expect(refused((model) => (model.withdrawals = 1))).toEqual(["withdrawals_present"]);
    expect(
      refused((model) => (model.referenceInputs = [{ txHash: "88".repeat(32), outputIndex: 0 }])),
    ).toEqual(["foreign_reference_input"]);
    expect(refused((model) => (model.extraBody = new Map([[30, 1]])))).toEqual(["undecodable"]);
  });
});

describe("checkTokenMoveTx: the tUSD-D mint", () => {
  const SIGNER = BUYER_BANK;
  const QUANTITY = 250_000n;
  const facts = () => ({
    nowMs: NOW_MS,
    slotConfig: SLOT_CONFIG,
    feeSponsorAddress: SPONSOR_ADDRESS,
    resolved: new Map<string, ChainUtxo>([
      [
        refKey(SPONSOR_REF),
        { ref: SPONSOR_REF, address: SPONSOR_ADDRESS, lovelace: 50_000_000n, assets: new Map() },
      ],
      [
        refKey(COLLATERAL_REF),
        { ref: COLLATERAL_REF, address: SPONSOR_ADDRESS, lovelace: 5_000_000n, assets: new Map() },
      ],
    ]),
    allowedReferenceInputs: [REGISTRY_REF, DEPOSIT_SCRIPT_REF],
  });
  const mint = () =>
    mintTxModel({ recipient: IMPORTER_ADDRESS, quantity: QUANTITY, signer: SIGNER, nowMs: NOW_MS });
  const check = (model: TxModel, quantity = QUANTITY, address = IMPORTER_ADDRESS) =>
    checkTokenMoveTx(encodeTx(model), {
      ...facts(),
      unit: DEPOSIT_UNIT,
      quantity,
      requiredSigners: [SIGNER],
      address,
    });

  it("accepts a mint of exactly the quantity asked for, to exactly the address asked for", () => {
    expect(check(mint())).toMatchObject({ ok: true });
  });

  it("refuses another quantity, another token, or a second token minted beside it", () => {
    expect(codes(check(mint(), QUANTITY + 1n))).toEqual(["wrong_mint", "wrong_recipient_output"]);
    const other = mint();
    other.mint = new Map([["f0".repeat(28) + "aa", QUANTITY]]);
    expect(codes(check(other))).toContain("wrong_mint");
    const two = mint();
    two.mint = new Map([
      [DEPOSIT_UNIT, QUANTITY],
      ["f0".repeat(28) + "aa", 1n],
    ]);
    // The fixture writes one policy per entry, so two entries are two policies.
    expect(codes(check(two))).toContain("wrong_mint");
    expect(codes(check(mint(), 0n))).toContain("wrong_mint");
  });

  it("refuses tokens that go elsewhere, are split, or travel with another token", () => {
    const elsewhere = mint();
    elsewhere.outputs[0] = { ...elsewhere.outputs[0]!, address: STRANGER_ADDRESS };
    expect(codes(check(elsewhere))).toEqual(["extra_payment_output", "wrong_recipient_output"]);
    const toSponsor = mint();
    toSponsor.outputs[0] = { ...toSponsor.outputs[0]!, address: SPONSOR_ADDRESS };
    expect(codes(check(toSponsor))).toEqual(["extra_payment_output", "wrong_recipient_output"]);
    const less = mint();
    less.outputs[0] = { ...less.outputs[0]!, assets: new Map([[DEPOSIT_UNIT, QUANTITY - 1n]]) };
    expect(codes(check(less))).toEqual(["wrong_recipient_output"]);
    const junk = mint();
    junk.outputs[0] = {
      ...junk.outputs[0]!,
      assets: new Map([
        [DEPOSIT_UNIT, QUANTITY],
        ["f0".repeat(28) + "aa", 1n],
      ]),
    };
    expect(codes(check(junk))).toEqual(["wrong_recipient_output"]);
  });

  it("refuses another signer, a spent script, a missing bound, and a redeemer that is not the mint's", () => {
    const signer = mint();
    signer.requiredSigners = ["0d".repeat(28)];
    expect(codes(check(signer))).toEqual(["wrong_required_signers"]);
    const open = mint();
    open.ttl = undefined;
    expect(codes(check(open))).toEqual(["missing_upper_bound"]);
    const spend = mint();
    spend.redeemers = [{ tag: 0, index: 0, data: "d87980" }];
    expect(codes(check(spend))).toEqual(["wrong_redeemer"]);
    const foreign = mint();
    foreign.inputs.push({ txHash: "88".repeat(32), outputIndex: 0 });
    expect(codes(check(foreign))).toEqual(["unknown_input"]);
  });
});

describe("checkTokenMoveTx: the burn of a repayment (#40)", () => {
  const KEY = LENDER;
  const ONE_TIME_ADDRESS = `60${KEY}`;
  const PAID = 3_000_000n;
  const payment: ChainUtxo = {
    ref: { txHash: "99".repeat(32), outputIndex: 1 },
    address: ONE_TIME_ADDRESS,
    lovelace: 2_000_000n,
    assets: new Map([[DEPOSIT_UNIT, PAID]]),
  };
  const facts = (held: ChainUtxo = payment) => ({
    nowMs: NOW_MS,
    slotConfig: SLOT_CONFIG,
    feeSponsorAddress: SPONSOR_ADDRESS,
    resolved: new Map<string, ChainUtxo>([
      [refKey(held.ref), held],
      [
        refKey(SPONSOR_REF),
        { ref: SPONSOR_REF, address: SPONSOR_ADDRESS, lovelace: 50_000_000n, assets: new Map() },
      ],
      [
        refKey(COLLATERAL_REF),
        { ref: COLLATERAL_REF, address: SPONSOR_ADDRESS, lovelace: 5_000_000n, assets: new Map() },
      ],
    ]),
    allowedReferenceInputs: [REGISTRY_REF, DEPOSIT_SCRIPT_REF],
  });
  const burn = () => burnTxModel({ payment, quantity: PAID, signer: KEY, nowMs: NOW_MS });
  const check = (model: TxModel, quantity = -PAID, held = payment) =>
    checkTokenMoveTx(encodeTx(model), {
      ...facts(held),
      unit: DEPOSIT_UNIT,
      quantity,
      requiredSigners: [KEY],
      address: ONE_TIME_ADDRESS,
    });

  it("burn_tx_checked_by_signing_policy: accepts a burn of exactly what the one-time address holds", () => {
    expect(check(burn())).toMatchObject({ ok: true });
  });

  it("refuses a burn of less than was paid, with the rest sent on", () => {
    const partial = burn();
    partial.mint = new Map([[DEPOSIT_UNIT, -(PAID - 1n)]]);
    partial.outputs.push({
      address: STRANGER_ADDRESS,
      lovelace: 1_000_000n,
      assets: new Map([[DEPOSIT_UNIT, 1n]]),
    });
    expect(codes(check(partial))).toEqual(["extra_payment_output", "wrong_mint"]);
    // Or kept at the one-time address: the repayment is burnt whole.
    const kept = burn();
    kept.mint = new Map([[DEPOSIT_UNIT, -(PAID - 1n)]]);
    kept.outputs[0] = { ...kept.outputs[0]!, assets: new Map([[DEPOSIT_UNIT, 1n]]) };
    expect(codes(check(kept))).toEqual(["wrong_mint", "wrong_recipient_output"]);
  });

  it("refuses a sweep: the tokens moved to another address instead of burnt", () => {
    const sweep = burn();
    sweep.mint = undefined;
    sweep.redeemers = [];
    sweep.outputs.push({
      address: STRANGER_ADDRESS,
      lovelace: 1_000_000n,
      assets: new Map([[DEPOSIT_UNIT, PAID]]),
    });
    expect(codes(check(sweep))).toEqual(["extra_payment_output", "wrong_mint", "wrong_redeemer"]);
  });

  it("refuses when the output spent holds another amount than the burn, or another token too", () => {
    const more = { ...payment, assets: new Map([[DEPOSIT_UNIT, PAID + 5n]]) };
    expect(codes(check(burn(), -PAID, more))).toEqual(["wrong_mint"]);
    const mixed = {
      ...payment,
      assets: new Map([
        [DEPOSIT_UNIT, PAID],
        ["f0".repeat(28) + "aa", 1n],
      ]),
    };
    expect(codes(check(burn(), -PAID, mixed))).toEqual(["wrong_mint"]);
  });

  it("refuses the ADA of the one-time address sent to a stranger, and another signer", () => {
    const drained = burn();
    drained.outputs[0] = { address: STRANGER_ADDRESS, lovelace: payment.lovelace };
    expect(codes(check(drained))).toEqual(["extra_payment_output"]);
    const signer = burn();
    signer.requiredSigners = ["0d".repeat(28)];
    expect(codes(check(signer))).toEqual(["wrong_required_signers"]);
  });
});

describe("the refusals of the checks after the Pledge", () => {
  it("each has a test here that produces it", () => {
    for (const code of [
      "wrong_title_status",
      "valid_past_expiry",
      "starts_before_enforceable_after",
      "wrong_mint",
      "wrong_recipient_output",
    ] as const) {
      expect(REFUSALS[code]).toBeTruthy();
      expect(produced, code).toContain(code);
    }
  });
});
