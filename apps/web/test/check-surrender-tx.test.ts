// @vitest-environment node
import { describe, expect, it } from "vitest";

import { BODY } from "@/lib/cardano/tx";
import { cbor, type BodyToWrite } from "@/lib/cardano/write";
import { TxCheckError, type TxRefusal } from "@/lib/wallet/check-buy-tx";
import { checkSurrenderTx, type SurrenderExpectation } from "@/lib/wallet/check-surrender-tx";
import { explainTxRefusal } from "@/lib/wallet/messages";

import {
  CARRIER,
  listedDatum,
  NOW,
  PLEDGE,
  TITLE_ADDRESS_HEX,
  TITLE_ID,
  TITLE_POLICY,
  TITLE_UTXO,
  VALID_UNTIL,
} from "./buy-fixtures";
import { OTHER_PAYMENT_KEY, PAYMENT_KEY, TEST_ADDRESS_HEX, TX_A, TX_B } from "./fake-cip30";
import * as f from "./surrender-fixtures";

/*
 * The importer's check of a Surrender transaction (issue #47: "burns exactly this title, pays
 * nothing away"). Each test changes one thing about an honest transaction, or about the title on
 * Cardano, and the check must refuse it by name.
 */

function refusal(
  unsignedTx: string,
  expected: SurrenderExpectation = f.surrenderExpectation(),
): TxRefusal | "passed" {
  try {
    checkSurrenderTx(unsignedTx, expected);
    return "passed";
  } catch (error) {
    if (error instanceof TxCheckError) return error.code;
    throw error;
  }
}
const changed = (change: (body: BodyToWrite) => void, expected?: SurrenderExpectation) =>
  refusal(f.surrenderTx(change), expected);

const OTHER_TITLE = "9e".repeat(32);

describe("an honest Surrender", () => {
  it("passes, and says who co-signs, what it costs the sponsor and when it ends", () => {
    const tx = f.surrenderTx();
    expect(checkSurrenderTx(tx, f.surrenderExpectation())).toEqual({
      unsignedTx: tx,
      summary: { carrier: CARRIER, fee: 412_345n, validUntil: VALID_UNTIL },
    });
  });

  it("passes without the parts a Surrender may leave out, and with ones that move nothing", () => {
    expect(
      changed((body) => {
        delete body.requiredSigners;
        delete body.referenceInputs;
        delete body.scriptDataHash;
        delete body.collateralReturn;
        delete body.totalCollateral;
      }),
    ).toBe("passed");
    expect(changed((body) => (body.networkId = 0))).toBe("passed");
    expect(
      changed((body) => {
        body.more = [
          [BODY.auxiliaryDataHash, cbor.bytes("ab".repeat(32))],
          [BODY.validFrom, cbor.uint(1)],
        ];
      }),
    ).toBe("passed");
  });

  it("passes whatever the sponsor's outputs are, as long as none holds a title", () => {
    expect(
      changed((body) => {
        body.outputs.push({
          address: f.SPONSOR_ADDRESS_HEX,
          lovelace: 2_000_000n,
          assets: [{ policyId: "77".repeat(28), assetName: "abcd", quantity: 5n }],
        });
      }),
    ).toBe("passed");
    expect(changed((body) => (body.outputs = []))).toBe("passed");
  });

  it("passes for a wallet that says it holds nothing", () => {
    expect(refusal(f.surrenderTx(), f.surrenderExpectation({ walletUtxos: [] }))).toBe("passed");
  });
});

describe("the title on Cardano", () => {
  it("refuses a title held by another key than the wallet's", () => {
    const expected = f.surrenderExpectation({ datum: f.heldDatum({ holder: OTHER_PAYMENT_KEY }) });
    expect(refusal(f.surrenderTx(), expected)).toBe("not-yours");
    // The wallet's key is what counts, not the one the title names.
    expect(refusal(f.surrenderTx(), f.surrenderExpectation({ holderKeyHash: OTHER_PAYMENT_KEY }))).toBe(
      "not-yours",
    );
  });

  it("refuses a title that is pledged or listed: a lender's or a buyer's claim stands", () => {
    const pledged = f.heldDatum({ status: { kind: "Pledged", pledge: PLEDGE } });
    expect(refusal(f.surrenderTx(), f.surrenderExpectation({ datum: pledged }))).toBe("not-free");
    const listed = { ...listedDatum(), holder: PAYMENT_KEY };
    expect(refusal(f.surrenderTx(), f.surrenderExpectation({ datum: listed }))).toBe("not-free");
  });

  it("says first what is wrong with the title, then with the transaction", () => {
    const expected = f.surrenderExpectation({ datum: f.heldDatum({ holder: OTHER_PAYMENT_KEY }) });
    expect(refusal("00", expected)).toBe("not-yours");
    expect(refusal("00")).toBe("unreadable");
  });
});

describe("what the transaction burns", () => {
  it("refuses a transaction that does not spend the title's output", () => {
    expect(changed((body) => body.inputs.shift())).toBe("title-not-spent");
    expect(changed((body) => (body.inputs[0] = { ...TITLE_UTXO, index: 0 }))).toBe("title-not-spent");
    expect(changed((body) => (body.inputs[0] = { txHash: TX_B, index: TITLE_UTXO.index }))).toBe(
      "title-not-spent",
    );
    // A reference to the title's output spends nothing.
    expect(
      changed((body) => {
        body.inputs.shift();
        body.referenceInputs = [TITLE_UTXO];
      }),
    ).toBe("title-not-spent");
  });

  it("refuses a transaction that burns nothing", () => {
    expect(changed((body) => delete body.mint)).toBe("not-burned");
    expect(changed((body) => (body.mint = []))).toBe("not-burned");
  });

  it.each([
    ["another title", { assetName: OTHER_TITLE }],
    ["a token of another contract with this title's name", { policyId: "77".repeat(28) }],
    ["two of this title's token", { quantity: -2n }],
    ["a mint of this title's token", { quantity: 1n }],
  ])("refuses a transaction that burns %s", (_, change) => {
    expect(changed((body) => (body.mint = [{ ...f.BURN, ...change }]))).toBe("not-burned");
  });

  it("refuses a transaction that burns or mints anything beside this title", () => {
    const extra = [
      { policyId: TITLE_POLICY, assetName: OTHER_TITLE, quantity: -1n },
      { policyId: TITLE_POLICY, assetName: OTHER_TITLE, quantity: 1n },
      { policyId: "77".repeat(28), assetName: "abcd", quantity: 1_000n },
    ];
    for (const more of extra) {
      expect(changed((body) => (body.mint = [{ ...f.BURN }, more]))).toBe("not-burned");
      expect(changed((body) => (body.mint = [more, { ...f.BURN }]))).toBe("not-burned");
    }
  });

  it("refuses a transaction that leaves a token of the title contract in an output", () => {
    const keep =
      (assetName: string, address = f.SPONSOR_ADDRESS_HEX) =>
      (body: BodyToWrite) => {
        body.outputs.push({
          address,
          lovelace: 2_000_000n,
          assets: [{ policyId: TITLE_POLICY, assetName, quantity: 1n }],
        });
      };
    // Another title of this key, moved by the same signature.
    expect(changed(keep(OTHER_TITLE))).toBe("title-kept");
    expect(changed(keep(OTHER_TITLE, TITLE_ADDRESS_HEX))).toBe("title-kept");
    // Even one sent to the wallet itself: a surrender moves no title.
    expect(changed(keep(OTHER_TITLE, TEST_ADDRESS_HEX))).toBe("title-kept");
    expect(changed(keep(TITLE_ID))).toBe("title-kept");
  });

  it("refuses an output to the title contract, and a title in the collateral's change", () => {
    expect(changed((body) => body.outputs.push({ address: TITLE_ADDRESS_HEX, lovelace: 2_000_000n }))).toBe(
      "title-kept",
    );
    expect(
      changed((body) => {
        body.collateralReturn = {
          address: f.SPONSOR_ADDRESS_HEX,
          lovelace: 4_381_482n,
          assets: [{ policyId: TITLE_POLICY, assetName: OTHER_TITLE, quantity: 1n }],
        };
      }),
    ).toBe("title-kept");
  });
});

describe("what the transaction takes from the wallet", () => {
  it("refuses a transaction that spends an output the wallet holds", () => {
    expect(changed((body) => body.inputs.push(f.WALLET_UTXO))).toBe("spends-wallet");
    expect(changed((body) => body.inputs.push(f.WALLET_COLLATERAL))).toBe("spends-wallet");
    expect(changed((body) => (body.inputs[1] = f.WALLET_UTXO))).toBe("spends-wallet");
  });

  it("refuses a transaction that puts an output of the wallet up as collateral", () => {
    expect(changed((body) => (body.collateral = [f.WALLET_COLLATERAL]))).toBe("spends-wallet");
    expect(changed((body) => body.collateral?.push(f.WALLET_UTXO))).toBe("spends-wallet");
  });

  it("tells the wallet's outputs apart by transaction and by index", () => {
    // The same transaction, another output: not the wallet's.
    expect(changed((body) => body.inputs.push({ txHash: TX_A, index: 1 }))).toBe("passed");
    expect(changed((body) => body.inputs.push({ txHash: TX_B, index: 0 }))).toBe("passed");
    // A reference input is read, not spent.
    expect(changed((body) => body.referenceInputs?.push(f.WALLET_UTXO))).toBe("passed");
  });
});

describe("the rest of the transaction", () => {
  it.each([
    ["a certificate", BODY.certificates],
    ["a withdrawal", BODY.withdrawals],
    ["a vote", BODY.votes],
    ["a proposal", BODY.proposals],
    ["a statement of the treasury", BODY.treasury],
    ["a treasury donation", BODY.donation],
    ["a part with an unknown number", 99],
  ])("refuses a transaction with %s", (_, part) => {
    expect(changed((body) => (body.more = [[part, cbor.uint(1)]]))).toBe("unexpected-part");
  });

  it("refuses a transaction for mainnet", () => {
    expect(changed((body) => (body.networkId = 1))).toBe("wrong-network");
  });

  it("refuses a transaction with no end, or one whose validity has ended", () => {
    expect(changed((body) => delete body.validUntil)).toBe("validity");
    expect(refusal(f.surrenderTx(), f.surrenderExpectation({ now: VALID_UNTIL }))).toBe("tx-expired");
    expect(refusal(f.surrenderTx(), f.surrenderExpectation({ now: VALID_UNTIL - 1 }))).toBe("passed");
    expect(refusal(f.surrenderTx(), f.surrenderExpectation({ now: NOW + 3_600_000 }))).toBe("tx-expired");
  });

  it("refuses what it cannot read, and does not hide an error of its own as a refusal", () => {
    expect(refusal("zz")).toBe("unreadable");
    expect(refusal(f.surrenderTx().slice(0, -2))).toBe("unreadable");
    const broken = { ...f.surrenderExpectation(), walletUtxos: null } as unknown as SurrenderExpectation;
    expect(() => checkSurrenderTx(f.surrenderTx(), broken)).toThrow(TypeError);
  });
});

describe("what the importer is told", () => {
  it.each(["not-yours", "not-free", "not-burned", "spends-wallet", "title-kept"] as const)(
    "has words of its own for %s",
    (code) => {
      const words = explainTxRefusal(code);
      expect(words.length).toBeGreaterThan(40);
      expect(words).not.toMatch(/undefined|\bnull\b/);
    },
  );

  it("words the refusals it shares with a payment for a surrender", () => {
    expect(explainTxRefusal("title-not-spent", "surrender")).toBe(
      "The transaction does not spend this title’s output on Cardano.",
    );
    expect(explainTxRefusal("unexpected-part", "surrender")).toMatch(
      /another part a surrender does not have/,
    );
    expect(explainTxRefusal("validity", "surrender")).toBe("The transaction has no end to its validity.");
    // A payment keeps its own words, and the rest are the same for both.
    expect(explainTxRefusal("title-not-spent")).toMatch(/the title this offer is for/);
    expect(explainTxRefusal("unexpected-part", "buy")).toMatch(/a purchase does not have/);
    expect(explainTxRefusal("validity")).toMatch(/after the offer runs out/);
    expect(explainTxRefusal("wrong-network", "surrender")).toBe(explainTxRefusal("wrong-network"));
    expect(explainTxRefusal("not-burned", "surrender")).toBe(explainTxRefusal("not-burned"));
  });

  it("says what a surrender must not do, in the words the check refuses with", () => {
    expect(explainTxRefusal("not-yours")).toMatch(/held by another key/);
    expect(explainTxRefusal("not-free")).toMatch(/pledged or listed/);
    expect(explainTxRefusal("not-burned")).toMatch(/exactly this title/);
    expect(explainTxRefusal("spends-wallet")).toMatch(/spends from this wallet/);
    expect(explainTxRefusal("title-kept")).toMatch(/leave a title token/);
  });
});
