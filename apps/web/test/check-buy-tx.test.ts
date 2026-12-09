// @vitest-environment node
import { describe, expect, it } from "vitest";

import { BODY } from "@/lib/cardano/tx";
import { cbor, encodeTitleDatum, type BodyToWrite } from "@/lib/cardano/write";
import type { TitleDatum } from "@/lib/chain/title-datum";
import {
  checkBuyTx,
  MAX_ADA_WITH_PAYMENT,
  MAX_ADA_WITH_TITLE,
  MAX_COLLATERAL,
  MAX_FEE,
  TxCheckError,
  type BuyExpectation,
  type TxRefusal,
} from "@/lib/wallet/check-buy-tx";

import * as f from "./buy-fixtures";
import {
  MAINNET_ADDRESS_HEX,
  OTHER_PAYMENT_KEY,
  PAYMENT_KEY,
  SCRIPT_ADDRESS_HEX,
  STAKE_KEY,
  TEST_ADDRESS,
} from "./fake-cip30";

/*
 * The importer's check of a Buy transaction (issue #47). The platform builds the transaction and
 * is not trusted to pay only what was agreed: each test here changes one thing about an honest
 * transaction, or about the listing on Cardano, and the check must refuse it by name.
 */

function refusal(unsignedTx: string, expected: BuyExpectation = f.expectation()): TxRefusal | "passed" {
  try {
    checkBuyTx(unsignedTx, expected);
    return "passed";
  } catch (error) {
    if (error instanceof TxCheckError) return error.code;
    throw error;
  }
}
const changed = (change: (body: BodyToWrite) => void, expected?: BuyExpectation) =>
  refusal(f.buyTx(change), expected);
const listed = (datum: TitleDatum) => f.expectation({ datum });

const STRANGER_HEX = `60${"99".repeat(28)}`;
const OTHER_TOKEN = { policyId: "77".repeat(28), assetName: f.DEPOSIT.assetName, quantity: 35_000n };

describe("an honest Buy", () => {
  it("passes, and says what it will do in the transaction's own figures", () => {
    const tx = f.buyTx();
    expect(checkBuyTx(tx, f.expectation())).toEqual({
      unsignedTx: tx,
      summary: {
        price: 50_000n,
        lenderAmount: 35_000n,
        sellerAmount: 15_000n,
        lender: f.LENDER,
        seller: f.SELLER,
        fee: 412_345n,
        totalCollateral: 620_000n,
        adaWithPayments: 2_800_000n,
        adaWithTitle: 2_500_000n,
        validUntil: f.VALID_UNTIL,
        expiresAt: f.EXPIRES_AT,
      },
    });
  });

  it("passes for a title that is not pledged: the seller gets the whole price and no lender is paid", () => {
    const expected = listed(f.listedFor(48_500, 0, null));
    const tx = f.buyTx((body) => {
      body.outputs = [f.titleOutput(), f.sellerOutput(48_500), f.changeOutput()];
    });
    expect(checkBuyTx(tx, expected).summary).toMatchObject({
      lenderAmount: 0n,
      sellerAmount: 48_500n,
      lender: null,
      adaWithPayments: 1_400_000n,
    });
  });

  it("passes when the lender is owed the whole price: the seller gets no output", () => {
    const expected = listed(f.listedFor(50_000, 50_000));
    const tx = f.buyTx((body) => {
      body.outputs = [f.titleOutput(), f.lenderOutput(50_000), f.changeOutput()];
    });
    expect(checkBuyTx(tx, expected).summary).toMatchObject({ lenderAmount: 50_000n, sellerAmount: 0n });
  });

  it("passes with change to any of the wallet's addresses, and without change at all", () => {
    expect(
      changed((body) => (body.outputs[f.AT.change]!.address = `00${OTHER_PAYMENT_KEY}${STAKE_KEY}`)),
    ).toBe("passed");
    expect(changed((body) => body.outputs.splice(f.AT.change, 1))).toBe("passed");
  });

  it("holds the limits the importer is told about: 5 ADA of fee, 10 of collateral, 5 with a payment, 10 with the title", () => {
    // Written out here, so that raising a limit in the code is a change someone has to mean.
    expect(MAX_FEE).toBe(5_000_000n);
    expect(MAX_COLLATERAL).toBe(10_000_000n);
    expect(MAX_ADA_WITH_PAYMENT).toBe(5_000_000n);
    expect(MAX_ADA_WITH_TITLE).toBe(10_000_000n);
  });

  it("passes at each limit, and without the parts a Buy may leave out", () => {
    expect(changed((body) => (body.fee = MAX_FEE))).toBe("passed");
    expect(changed((body) => (body.totalCollateral = MAX_COLLATERAL))).toBe("passed");
    expect(changed((body) => (body.outputs[f.AT.lender]!.lovelace = MAX_ADA_WITH_PAYMENT))).toBe("passed");
    expect(changed((body) => (body.outputs[f.AT.seller]!.lovelace = MAX_ADA_WITH_PAYMENT))).toBe("passed");
    expect(changed((body) => (body.outputs[f.AT.title]!.lovelace = MAX_ADA_WITH_TITLE))).toBe("passed");
    expect(changed((body) => (body.networkId = 0))).toBe("passed");
    expect(
      changed((body) => {
        delete body.requiredSigners;
        delete body.referenceInputs;
        delete body.scriptDataHash;
        delete body.collateral;
      }),
    ).toBe("passed");
    // Metadata and a start of validity move nothing.
    expect(
      changed((body) => {
        body.more = [
          [BODY.auxiliaryDataHash, cbor.bytes("ab".repeat(32))],
          [BODY.validFrom, cbor.uint(1)],
        ];
      }),
    ).toBe("passed");
  });
});

describe("what the transaction pays", () => {
  it("refuses an extra output to someone else", () => {
    expect(changed((body) => body.outputs.push({ address: STRANGER_HEX, lovelace: 1_000_000n }))).toBe(
      "stray-output",
    );
    expect(changed((body) => body.outputs.push({ address: SCRIPT_ADDRESS_HEX, lovelace: 1_000_000n }))).toBe(
      "stray-output",
    );
  });

  it("refuses change that goes to an address the wallet does not have", () => {
    expect(changed((body) => (body.outputs[f.AT.change]!.address = STRANGER_HEX))).toBe("stray-output");
    // The same key on mainnet is not this wallet's address either.
    expect(changed((body) => (body.outputs[f.AT.change]!.address = MAINNET_ADDRESS_HEX))).toBe(
      "stray-output",
    );
  });

  it("counts an address as the wallet's only if the wallet named it", () => {
    const onlyChange = f.expectation({ ownAddresses: [TEST_ADDRESS] });
    expect(changed(() => undefined, onlyChange)).toBe("collateral");
    expect(
      changed((body) => (body.collateralReturn!.address = body.outputs[f.AT.change]!.address), onlyChange),
    ).toBe("passed");
    // An address that is not Bech32 names nothing.
    expect(changed(() => undefined, f.expectation({ ownAddresses: ["addr_test1nonsense"] }))).toBe(
      "collateral",
    );
  });

  it.each([
    ["less than the listing says", 34_999],
    ["more than the listing says", 35_001],
    ["the whole price", 50_000],
  ])("refuses a payment to the lender of %s", (_, quantity) => {
    expect(changed((body) => (body.outputs[f.AT.lender] = f.lenderOutput(quantity)))).toBe("lender-payment");
  });

  it.each([
    ["less than the rest of the price", 14_999],
    ["more than the rest of the price", 15_001],
    ["the whole price", 50_000],
  ])("refuses a payment to the seller of %s", (_, quantity) => {
    expect(changed((body) => (body.outputs[f.AT.seller] = f.sellerOutput(quantity)))).toBe("seller-payment");
  });

  it("refuses a missing payment, and a payment made twice", () => {
    expect(changed((body) => body.outputs.splice(f.AT.lender, 1))).toBe("lender-payment");
    expect(changed((body) => body.outputs.splice(f.AT.seller, 1))).toBe("seller-payment");
    expect(changed((body) => body.outputs.push(f.lenderOutput()))).toBe("lender-payment");
    expect(changed((body) => body.outputs.push(f.sellerOutput()))).toBe("seller-payment");
    // Two halves are not one payment.
    expect(
      changed((body) => body.outputs.splice(f.AT.lender, 1, f.lenderOutput(17_500), f.lenderOutput(17_500))),
    ).toBe("lender-payment");
  });

  it("refuses a payment in another token, or with another token beside it", () => {
    const withToken = (at: number, assets: (typeof OTHER_TOKEN)[]) =>
      changed((body) => (body.outputs[at]!.assets = assets));
    // The same name under another policy is not tUSD-D.
    expect(withToken(f.AT.lender, [OTHER_TOKEN])).toBe("lender-payment");
    expect(withToken(f.AT.lender, [{ ...f.DEPOSIT, quantity: 35_000n }, OTHER_TOKEN])).toBe("lender-payment");
    expect(withToken(f.AT.lender, [{ ...f.DEPOSIT, assetName: "74555344", quantity: 35_000n }])).toBe(
      "lender-payment",
    );
    expect(withToken(f.AT.seller, [{ ...f.DEPOSIT, quantity: 15_000n }, OTHER_TOKEN])).toBe("seller-payment");
    expect(withToken(f.AT.seller, [])).toBe("seller-payment");
  });

  it("refuses a payment that carries more ADA than a token payment needs", () => {
    expect(changed((body) => (body.outputs[f.AT.lender]!.lovelace = MAX_ADA_WITH_PAYMENT + 1n))).toBe(
      "lender-payment",
    );
    expect(changed((body) => (body.outputs[f.AT.seller]!.lovelace = MAX_ADA_WITH_PAYMENT + 1n))).toBe(
      "seller-payment",
    );
  });

  it("refuses a payment or change with a script stored in it", () => {
    expect(changed((body) => (body.outputs[f.AT.lender]!.scriptRef = true))).toBe("lender-payment");
    expect(changed((body) => (body.outputs[f.AT.seller]!.scriptRef = true))).toBe("seller-payment");
    expect(changed((body) => (body.outputs[f.AT.change]!.scriptRef = true))).toBe("stray-output");
  });

  it("refuses a payment to the lender's or the seller's key on mainnet, or to a script with that hash", () => {
    expect(changed((body) => (body.outputs[f.AT.lender]!.address = `61${f.LENDER}`))).toBe("stray-output");
    expect(changed((body) => (body.outputs[f.AT.seller]!.address = `61${f.SELLER}`))).toBe("stray-output");
    expect(changed((body) => (body.outputs[f.AT.lender]!.address = `70${f.LENDER}`))).toBe("stray-output");
    expect(changed((body) => (body.outputs[f.AT.seller]!.address = `70${f.SELLER}`))).toBe("stray-output");
  });

  it("accepts a payment to the right key whatever stake part its address has", () => {
    expect(changed((body) => (body.outputs[f.AT.lender]!.address = `00${f.LENDER}${STAKE_KEY}`))).toBe(
      "passed",
    );
    expect(changed((body) => (body.outputs[f.AT.seller]!.address = `20${f.SELLER}${STAKE_KEY}`))).toBe(
      "passed",
    );
  });

  it("refuses any output to a lender when the listing owes the lender nothing", () => {
    // Pledged, but nothing owed: an output to the lender's key is not part of this sale.
    expect(changed(() => undefined, listed(f.listedFor(50_000, 0)))).toBe("lender-payment");
    // Not pledged: there is no lender, so the same output goes to a stranger.
    expect(changed(() => undefined, listed(f.listedFor(50_000, 0, null)))).toBe("stray-output");
  });

  it("refuses any output to the seller when the lender is owed the whole price", () => {
    expect(
      changed(
        (body) => (body.outputs[f.AT.lender] = f.lenderOutput(50_000)),
        listed(f.listedFor(50_000, 50_000)),
      ),
    ).toBe("seller-payment");
  });
});

describe("where the title goes", () => {
  const titleWith = (change: Partial<TitleDatum>) =>
    changed((body) => (body.outputs[f.AT.title] = f.titleOutput(f.boughtDatum(change))));

  it("refuses a transaction that does not spend the listed title's output", () => {
    expect(changed((body) => (body.inputs[0] = { txHash: "00".repeat(32), index: 1 }))).toBe(
      "title-not-spent",
    );
    // The same transaction, another output of it.
    expect(changed((body) => (body.inputs[0] = { ...f.TITLE_UTXO, index: 0 }))).toBe("title-not-spent");
    expect(changed((body) => body.inputs.shift())).toBe("title-not-spent");
  });

  it("refuses a title that does not come back to the contract, or comes back twice", () => {
    expect(changed((body) => body.outputs.splice(f.AT.title, 1))).toBe("title-output");
    expect(changed((body) => body.outputs.push(f.titleOutput()))).toBe("title-output");
    // To the wallet itself: the contract would refuse it, and the collateral would be taken.
    expect(changed((body) => (body.outputs[f.AT.title]!.address = body.outputs[f.AT.change]!.address))).toBe(
      "title-output",
    );
  });

  it("refuses a title output that holds anything but the one title token", () => {
    const TITLE = { policyId: f.TITLE_POLICY, assetName: f.TITLE_ID, quantity: 1n };
    const holding = (assets: (typeof TITLE)[]) =>
      changed((body) => (body.outputs[f.AT.title]!.assets = assets));
    expect(holding([])).toBe("title-output");
    expect(holding([{ ...TITLE, quantity: 2n }])).toBe("title-output");
    expect(holding([{ ...TITLE, assetName: "aa".repeat(32) }])).toBe("title-output");
    expect(holding([{ ...TITLE, policyId: "bb".repeat(28) }])).toBe("title-output");
    expect(holding([TITLE, OTHER_TOKEN])).toBe("title-output");
  });

  it("refuses a title output with more ADA than a title needs, without a datum, or with a script", () => {
    expect(changed((body) => (body.outputs[f.AT.title]!.lovelace = MAX_ADA_WITH_TITLE + 1n))).toBe(
      "title-output",
    );
    expect(changed((body) => delete body.outputs[f.AT.title]!.inlineDatum)).toBe("title-output");
    expect(changed((body) => (body.outputs[f.AT.title]!.scriptRef = true))).toBe("title-output");
  });

  it("refuses a title that would not be this wallet's afterwards", () => {
    expect(titleWith({ holder: f.SELLER })).toBe("title-output");
    expect(titleWith({ holder: OTHER_PAYMENT_KEY })).toBe("title-output");
    expect(titleWith({ status: f.listedDatum().status })).toBe("title-output");
    expect(titleWith({ status: { kind: "Pledged", pledge: f.PLEDGE } })).toBe("title-output");
  });

  it("refuses a title whose carrier or commitments would change", () => {
    expect(titleWith({ carrier: "00".repeat(28) })).toBe("title-output");
    expect(titleWith({ blCommitment: "00".repeat(32) })).toBe("title-output");
    expect(titleWith({ docCommitment: "00".repeat(32) })).toBe("title-output");
  });

  it("refuses a title datum it cannot read", () => {
    expect(changed((body) => (body.outputs[f.AT.title]!.inlineDatum = cbor.uint(7)))).toBe("title-output");
    expect(
      changed(
        (body) => (body.outputs[f.AT.title]!.inlineDatum = encodeTitleDatum(f.boughtDatum()).slice(0, -1)),
      ),
    ).toBe("unreadable");
  });
});

describe("the rest of the transaction", () => {
  it("refuses a transaction that mints or burns", () => {
    expect(changed((body) => (body.mint = [{ ...f.DEPOSIT, quantity: 1_000_000n }]))).toBe("mints");
    expect(
      changed((body) => (body.mint = [{ policyId: f.TITLE_POLICY, assetName: f.TITLE_ID, quantity: -1n }])),
    ).toBe("mints");
    expect(changed((body) => (body.mint = []))).toBe("mints");
  });

  it.each([
    ["a certificate", BODY.certificates],
    ["a withdrawal", BODY.withdrawals],
    ["a vote", BODY.votes],
    ["a proposal", BODY.proposals],
    ["a treasury figure", BODY.treasury],
    ["a donation", BODY.donation],
    ["a part with an unknown number", 23],
    ["an update, from an older era", 6],
  ])("refuses a transaction with %s", (_, part) => {
    expect(changed((body) => (body.more = [[part, cbor.uint(1)]]))).toBe("unexpected-part");
  });

  it("refuses a transaction for mainnet", () => {
    expect(changed((body) => (body.networkId = 1))).toBe("wrong-network");
  });

  it("refuses a transaction with no end, or one that outlasts the listing", () => {
    const slot = (at: number) => BigInt(Math.floor((at - 1_655_683_200_000) / 1000));
    expect(changed((body) => delete body.validUntil)).toBe("validity");
    expect(changed((body) => (body.validUntil = slot(f.EXPIRES_AT)))).toBe("validity");
    expect(changed((body) => (body.validUntil = slot(f.EXPIRES_AT + 1000)))).toBe("validity");
    expect(changed((body) => (body.validUntil = slot(f.EXPIRES_AT - 1000)))).toBe("passed");
    // A slot from before Preprod counted in seconds has no time this check knows.
    expect(changed((body) => (body.validUntil = 86_399n))).toBe("validity");
    expect(changed((body) => (body.validUntil = 2n ** 63n))).toBe("validity");
  });

  it("refuses a transaction whose validity has already ended", () => {
    const slot = (at: number) => BigInt(Math.floor((at - 1_655_683_200_000) / 1000));
    expect(changed((body) => (body.validUntil = slot(f.NOW)))).toBe("tx-expired");
    expect(changed((body) => (body.validUntil = slot(f.NOW - 60_000)))).toBe("tx-expired");
    expect(changed((body) => (body.validUntil = slot(f.NOW + 1000)))).toBe("passed");
  });

  it("refuses a fee above the limit", () => {
    expect(changed((body) => (body.fee = MAX_FEE + 1n))).toBe("fee-too-high");
    expect(changed((body) => (body.fee = 500_000_000n))).toBe("fee-too-high");
  });

  it("refuses collateral that is not stated, is above the limit, or does not come back", () => {
    expect(changed((body) => delete body.totalCollateral)).toBe("collateral");
    expect(changed((body) => (body.totalCollateral = MAX_COLLATERAL + 1n))).toBe("collateral");
    expect(changed((body) => delete body.collateralReturn)).toBe("collateral");
    expect(changed((body) => (body.collateralReturn!.address = STRANGER_HEX))).toBe("collateral");
    expect(changed((body) => (body.collateralReturn!.scriptRef = true))).toBe("collateral");
  });
});

describe("the listing on Cardano", () => {
  const settlement = { kind: "AtomicSwap", price: f.PRICE, lenderAmount: f.LENDER_AMOUNT } as const;
  const terms = { buyer: PAYMENT_KEY, expiresAt: f.EXPIRES_AT, settlement };
  const honest = f.buyTx();

  it("refuses to pay for a title that is not listed for tUSD-D", () => {
    expect(refusal(honest, listed(f.listedDatum({ status: { kind: "Active" } })))).toBe("not-for-sale");
    expect(refusal(honest, listed(f.listedDatum({ status: { kind: "Pledged", pledge: f.PLEDGE } })))).toBe(
      "not-for-sale",
    );
    expect(
      refusal(
        honest,
        listed(
          f.listedDatum({
            status: {
              kind: "Listed",
              pledge: f.PLEDGE,
              terms: {
                ...terms,
                settlement: { kind: "BankConfirmed", buyerBank: "cc".repeat(28), termsHash: "dd".repeat(32) },
              },
            },
          }),
        ),
      ),
    ).toBe("not-for-sale");
  });

  it("refuses a listing addressed to another key", () => {
    expect(
      refusal(
        honest,
        listed(
          f.listedDatum({
            status: { kind: "Listed", pledge: f.PLEDGE, terms: { ...terms, buyer: OTHER_PAYMENT_KEY } },
          }),
        ),
      ),
    ).toBe("not-for-you");
    expect(refusal(honest, f.expectation({ buyerKeyHash: OTHER_PAYMENT_KEY }))).toBe("not-for-you");
  });

  it("refuses a listing that has run out", () => {
    expect(refusal(honest, f.expectation({ now: f.EXPIRES_AT }))).toBe("listing-expired");
    expect(refusal(honest, f.expectation({ now: f.EXPIRES_AT + 1 }))).toBe("listing-expired");
  });

  it.each([
    ["a price of nothing", f.listedFor(0, 0)],
    ["a price below nothing", f.listedFor(-1, 0, null)],
    ["a lender amount above the price", f.listedFor(50_000, 50_001)],
    ["a lender amount below nothing", f.listedFor(50_000, -1)],
    ["a lender amount without a pledge", f.listedFor(50_000, 35_000, null)],
    ["a lender who is the seller", f.listedFor(50_000, 35_000, { ...f.PLEDGE, lender: f.SELLER })],
  ])("refuses a listing with %s", (_, datum) => {
    expect(refusal(honest, listed(datum))).toBe("not-for-sale");
  });

  it("says first what is wrong with the listing, then with the transaction", () => {
    expect(refusal("nonsense", listed(f.listedDatum({ status: { kind: "Active" } })))).toBe("not-for-sale");
    expect(refusal("nonsense")).toBe("unreadable");
  });
});

describe("a transaction that cannot be read", () => {
  const honest = f.buyTx();

  it.each([
    ["text that is not hexadecimal", "the transaction"],
    ["capitals", honest.toUpperCase()],
    ["nothing", ""],
    ["half of it", honest.slice(0, honest.length / 2)],
    ["one byte too few", honest.slice(0, -2)],
    ["one byte too many", `${honest}00`],
    ["half a byte too many", `${honest}0`],
    ["a body alone", honest.slice(2, -6)],
  ])("refuses %s", (_, tx) => {
    expect(refusal(tx)).toBe("unreadable");
  });

  it("refuses a body that names a part twice, or whose part is not what it should be", () => {
    expect(changed((body) => (body.more = [[BODY.fee, cbor.uint(1)]]))).toBe("unreadable");
    expect(
      changed((body) => {
        delete body.collateralReturn;
        body.more = [[BODY.collateralReturn, cbor.uint(1)]];
      }),
    ).toBe("unreadable");
    expect(
      changed((body) => {
        delete body.validUntil;
        body.more = [[BODY.validUntil, cbor.text("soon")]];
      }),
    ).toBe("unreadable");
  });

  it("does not hide an error of its own as a refusal", () => {
    expect(() => checkBuyTx(honest, null as unknown as BuyExpectation)).toThrow(TypeError);
  });
});
