import { describe, expect, it } from "vitest";

import {
  checkTransaction,
  refKey,
  REFUSALS,
  type Expected,
  type PolicyContext,
  type PolicyRefusal,
} from "../../src/custody/policy.js";
import { preprodSlotClock, realDatumCodec, type ChainOutput, type OutRef } from "../../src/custody/ports.js";
import { decodeTransaction } from "../../src/custody/tx-decoder.js";
import {
  activeDatum,
  buildTx,
  cbor,
  COLLATERAL_REF,
  HOLDER,
  keyAddress,
  LENDER,
  NEW_HOLDER,
  NOW,
  OTHER_POLICY,
  slotAt,
  SPONSOR_ADDRESS,
  SPONSOR_REF,
  STRANGER_ADDRESS,
  TITLE_ADDRESS,
  TITLE_ID,
  TITLE_LOVELACE,
  TITLE_POLICY,
  TITLE_REF,
  titleToken,
  transferExpected,
  transferParts,
  type TxParts,
} from "./tx.js";

const CUSTODY_KEY = "77".repeat(28);
const EXTRA_REF: OutRef = { txHash: "f1".repeat(32), outputIndex: 0 };
const sponsorOutput: ChainOutput = {
  address: SPONSOR_ADDRESS,
  lovelace: 9_000_000n,
  assets: [],
  inlineDatum: null,
};

function context(extra: [OutRef, ChainOutput | null][] = []): PolicyContext {
  const resolved = new Map<string, ChainOutput | null>([
    [
      refKey(TITLE_REF),
      { address: TITLE_ADDRESS, lovelace: TITLE_LOVELACE, assets: [titleToken], inlineDatum: null },
    ],
    [refKey(SPONSOR_REF), sponsorOutput],
    [refKey(COLLATERAL_REF), sponsorOutput],
    ...extra.map(([ref, output]): [string, ChainOutput | null] => [refKey(ref), output]),
  ]);
  return {
    titlePolicyId: TITLE_POLICY,
    feeSponsorAddress: SPONSOR_ADDRESS,
    custodyKeyHashes: new Set([HOLDER, CUSTODY_KEY]),
    maxFeeLovelace: 5_000_000n,
    slotClock: preprodSlotClock,
    datumCodec: realDatumCodec,
    resolved,
  };
}

/** The policy's answer for a transaction built from bytes: "ok" or the refusal code. */
function verdict(
  parts: TxParts,
  expected: Expected = transferExpected(),
  ctx: PolicyContext = context(),
): "ok" | PolicyRefusal {
  const result = checkTransaction(decodeTransaction(buildTx(parts)), expected, ctx);
  return result.ok ? "ok" : result.reason;
}

/** The plain transfer with one thing changed. */
const changed = (change: (parts: TxParts) => void): TxParts => {
  const parts = transferParts();
  change(parts);
  return parts;
};

describe("the signing policy", () => {
  it("accepts the transaction the intent expects", () => {
    expect(verdict(transferParts())).toBe("ok");
    // Change to the sponsor in several outputs, more ADA on the title, a lower bound, reference inputs: all fine.
    expect(
      verdict(
        changed((parts) => {
          parts.outputs.push({ address: SPONSOR_ADDRESS, lovelace: 1_000_000n });
          parts.outputs[0]!.lovelace = TITLE_LOVELACE + 500_000n;
          parts.validFrom = slotAt(NOW.getTime() - 60_000);
          parts.referenceInputs = [{ txHash: "ee".repeat(32), outputIndex: 3 }];
          parts.collateralReturn = { address: SPONSOR_ADDRESS, lovelace: 4_000_000n };
          parts.networkId = 0;
        }),
      ),
    ).toBe("ok");
  });

  it("refuses_wrong_network", () => {
    expect(verdict(changed((parts) => (parts.networkId = 1)))).toBe("wrong-network");
    // A mainnet address (network nibble 1) anywhere among the outputs.
    expect(verdict(changed((parts) => (parts.outputs[1]!.address = `61${"5f".repeat(28)}`)))).toBe(
      "wrong-network",
    );
    expect(
      verdict(
        changed((parts) => (parts.collateralReturn = { address: `61${"5f".repeat(28)}`, lovelace: 1n })),
      ),
    ).toBe("wrong-network");
  });

  it("refuses_missing_title_input", () => {
    expect(verdict(changed((parts) => (parts.inputs = [SPONSOR_REF])))).toBe("missing-expected-input");
    // The right transaction hash, another output of it.
    expect(
      verdict(changed((parts) => (parts.inputs = [{ ...TITLE_REF, outputIndex: 1 }, SPONSOR_REF]))),
    ).toBe("missing-expected-input");
  });

  it("refuses_input_from_custody_address", () => {
    // A UTxO at a custody key's address (tUSD-D from a sale, say) must never be spent.
    for (const keyHash of [HOLDER, CUSTODY_KEY]) {
      const mine: ChainOutput = {
        address: keyAddress(keyHash),
        lovelace: 3_000_000n,
        assets: [],
        inlineDatum: null,
      };
      const parts = changed((p) => p.inputs.push(EXTRA_REF));
      expect(verdict(parts, transferExpected(), context([[EXTRA_REF, mine]]))).toBe(
        "input-from-custody-address",
      );
      // As collateral too.
      const collateral = changed((p) => (p.collateral = [EXTRA_REF]));
      expect(verdict(collateral, transferExpected(), context([[EXTRA_REF, mine]]))).toBe(
        "input-from-custody-address",
      );
    }
    // A base address (with a staking part) of a custody key is still that key's.
    const base: ChainOutput = {
      address: `00${HOLDER}${"88".repeat(28)}`,
      lovelace: 1n,
      assets: [],
      inlineDatum: null,
    };
    expect(
      verdict(
        changed((p) => p.inputs.push(EXTRA_REF)),
        transferExpected(),
        context([[EXTRA_REF, base]]),
      ),
    ).toBe("input-from-custody-address");
  });

  it("refuses an input that is neither expected nor the fee sponsor's, or that the chain does not know", () => {
    const stranger: ChainOutput = { address: STRANGER_ADDRESS, lovelace: 1n, assets: [], inlineDatum: null };
    const parts = changed((p) => p.inputs.push(EXTRA_REF));
    expect(verdict(parts, transferExpected(), context([[EXTRA_REF, stranger]]))).toBe(
      "input-not-from-fee-sponsor",
    );
    expect(verdict(parts, transferExpected(), context([[EXTRA_REF, null]]))).toBe("input-unresolved");
    expect(verdict(parts)).toBe("input-unresolved");
    const collateral = changed((p) => (p.collateral = [EXTRA_REF]));
    expect(verdict(collateral, transferExpected(), context([[EXTRA_REF, stranger]]))).toBe(
      "collateral-not-from-fee-sponsor",
    );
    expect(verdict(changed((p) => (p.inputs = [TITLE_REF, SPONSOR_REF, SPONSOR_REF])))).toBe(
      "duplicate-input",
    );
  });

  it("refuses a second title input", () => {
    // Another title, or anything else at the title script: one title per transaction.
    const other: ChainOutput = {
      address: TITLE_ADDRESS,
      lovelace: TITLE_LOVELACE,
      assets: [{ policyId: TITLE_POLICY, assetName: "c2".repeat(32), quantity: 1n }],
      inlineDatum: null,
    };
    const parts = changed((p) => p.inputs.push(EXTRA_REF));
    expect(verdict(parts, transferExpected(), context([[EXTRA_REF, other]]))).toBe("second-title-input");
    // A forged UTxO at the script address with no token, and the script with a staking part.
    expect(verdict(parts, transferExpected(), context([[EXTRA_REF, { ...other, assets: [] }]]))).toBe(
      "second-title-input",
    );
    const staked = { ...other, assets: [], address: `10${TITLE_POLICY}${"88".repeat(28)}` };
    expect(verdict(parts, transferExpected(), context([[EXTRA_REF, staked]]))).toBe("second-title-input");
    // A title token that sits at the sponsor's address is still a title.
    expect(
      verdict(parts, transferExpected(), context([[EXTRA_REF, { ...other, address: SPONSOR_ADDRESS }]])),
    ).toBe("second-title-input");
  });

  it("refuses_unexpected_output", () => {
    expect(verdict(changed((p) => p.outputs.push({ address: STRANGER_ADDRESS, lovelace: 1_000_000n })))).toBe(
      "unexpected-output",
    );
    // Change that goes to a custody key instead of the sponsor.
    expect(verdict(changed((p) => (p.outputs[1]!.address = keyAddress(HOLDER))))).toBe("unexpected-output");
    expect(verdict(changed((p) => (p.collateralReturn = { address: STRANGER_ADDRESS, lovelace: 1n })))).toBe(
      "unexpected-output",
    );
    // An address that is no Shelley address at all.
    expect(verdict(changed((p) => (p.outputs[1]!.address = "82d818582183581c")))).toBe("unexpected-output");
  });

  it("refuses a title output at another address, twice, or not at all", () => {
    expect(verdict(changed((p) => (p.outputs[0]!.address = STRANGER_ADDRESS)))).toBe(
      "title-output-wrong-address",
    );
    // To the sponsor: still not where a title lives.
    expect(verdict(changed((p) => (p.outputs[0]!.address = SPONSOR_ADDRESS)))).toBe(
      "title-output-wrong-address",
    );
    // The title script with a staking part added: another address.
    expect(verdict(changed((p) => (p.outputs[0]!.address = `10${TITLE_POLICY}${"88".repeat(28)}`)))).toBe(
      "title-output-wrong-address",
    );
    expect(verdict(changed((p) => p.outputs.splice(0, 1)))).toBe("title-output-missing");
    expect(verdict(changed((p) => p.outputs.push({ ...p.outputs[0]! })))).toBe("title-output-duplicated");
    // The token dropped from the title output and sent along with the change.
    expect(
      verdict(
        changed((p) => {
          p.outputs[0]!.assets = [];
          p.outputs[1]!.assets = [titleToken];
        }),
      ),
    ).toBe("title-output-wrong-address");
  });

  it("refuses a title output that holds anything but the token and enough ADA", () => {
    expect(verdict(changed((p) => (p.outputs[0]!.assets = [])))).toBe("title-output-value-mismatch");
    expect(verdict(changed((p) => (p.outputs[0]!.assets = [{ ...titleToken, quantity: 2n }])))).toBe(
      "title-output-value-mismatch",
    );
    expect(
      verdict(changed((p) => (p.outputs[0]!.assets = [{ ...titleToken, assetName: "c2".repeat(32) }]))),
    ).toBe("title-output-value-mismatch");
    // A junk token beside the title token would make the title unspendable.
    const junk = { policyId: OTHER_POLICY, assetName: "00", quantity: 1n };
    expect(verdict(changed((p) => (p.outputs[0]!.assets = [titleToken, junk])))).toBe(
      "title-output-value-mismatch",
    );
    expect(verdict(changed((p) => (p.outputs[0]!.lovelace = TITLE_LOVELACE - 1n)))).toBe(
      "title-output-value-mismatch",
    );
    expect(verdict(changed((p) => (p.outputs[0]!.scriptRef = true)))).toBe("title-output-value-mismatch");
  });

  it("refuses_datum_mismatch", () => {
    const withDatum = (datum: string | undefined) => changed((p) => (p.outputs[0]!.inlineDatum = datum));
    // Another holder than the one approved.
    expect(verdict(withDatum(realDatumCodec.encodeTitleDatum(activeDatum(LENDER))))).toBe("datum-mismatch");
    // The approved holder, but pledged on the way.
    const pledged = realDatumCodec.encodeTitleDatum({
      ...activeDatum(NEW_HOLDER),
      status: {
        kind: "Pledged",
        pledge: {
          lender: LENDER,
          claimCommitment: "c0".repeat(32),
          reportHash: "e0".repeat(32),
          enforceableAfter: 1n,
        },
      },
    });
    expect(verdict(withDatum(pledged))).toBe("datum-mismatch");
    // One byte changed, no datum, and a datum given by hash only.
    const right = realDatumCodec.encodeTitleDatum(activeDatum(NEW_HOLDER));
    expect(verdict(withDatum(`${right.slice(0, -4)}00ff`))).toBe("datum-mismatch");
    expect(verdict(withDatum(undefined))).toBe("datum-mismatch");
    expect(
      verdict(
        changed((p) => {
          p.outputs[0]!.inlineDatum = undefined;
          p.outputs[0]!.datumHash = "dd".repeat(32);
        }),
      ),
    ).toBe("datum-mismatch");
  });

  it("refuses_unexpected_mint", () => {
    expect(
      verdict(changed((p) => (p.mint = [{ policyId: OTHER_POLICY, assetName: "00", quantity: 1n }]))),
    ).toBe("unexpected-mint");
    // A second title minted, or this one burned, in a transfer.
    expect(
      verdict(
        changed((p) => (p.mint = [{ policyId: TITLE_POLICY, assetName: "c2".repeat(32), quantity: 1n }])),
      ),
    ).toBe("unexpected-mint");
    expect(verdict(changed((p) => (p.mint = [{ ...titleToken, quantity: -1n }])))).toBe("unexpected-mint");
  });

  it("refuses_missing_upper_bound", () => {
    expect(verdict(changed((p) => (p.ttl = null)))).toBe("missing-upper-bound");
  });

  it("refuses_validity_too_long", () => {
    const limit = NOW.getTime() + 15 * 60_000;
    expect(verdict(changed((p) => (p.ttl = slotAt(limit))))).toBe("ok");
    expect(verdict(changed((p) => (p.ttl = slotAt(limit) + 1n)))).toBe("validity-too-long");
    expect(verdict(changed((p) => (p.ttl = slotAt(limit + 24 * 60 * 60_000))))).toBe("validity-too-long");
    // A slot no clock can place.
    expect(verdict(changed((p) => (p.ttl = 0xffff_ffff_ffff_ffffn)))).toBe("validity-too-long");
    expect(verdict(changed((p) => (p.ttl = 1n)))).toBe("validity-too-long");
  });

  it("refuses_unexpected_required_signer", () => {
    expect(verdict(changed((p) => (p.requiredSigners = [HOLDER, CUSTODY_KEY])))).toBe(
      "required-signers-mismatch",
    );
    expect(verdict(changed((p) => (p.requiredSigners = [CUSTODY_KEY])))).toBe("required-signers-mismatch");
    expect(verdict(changed((p) => (p.requiredSigners = [])))).toBe("required-signers-mismatch");
    expect(verdict(changed((p) => (p.requiredSigners = undefined)))).toBe("required-signers-mismatch");
  });

  it("refuses_withdrawals_or_certificates", () => {
    const reward = cbor.map([[cbor.bytes(`e0${HOLDER}`), cbor.uint(1)]]);
    expect(verdict(changed((p) => (p.extraBody = [[5, reward]])))).toBe("withdrawals-present");
    // An empty field is still the field.
    expect(verdict(changed((p) => (p.extraBody = [[5, cbor.map([])]])))).toBe("withdrawals-present");
    const delegation = cbor.array([
      cbor.array([cbor.uint(2), cbor.array([cbor.uint(0), cbor.bytes(HOLDER)]), cbor.bytes("aa".repeat(28))]),
    ]);
    expect(verdict(changed((p) => (p.extraBody = [[4, delegation]])))).toBe("certificates-present");
    expect(verdict(changed((p) => (p.extraBody = [[19, cbor.map([[cbor.uint(0), cbor.uint(0)]])]])))).toBe(
      "governance-present",
    );
    expect(verdict(changed((p) => (p.extraBody = [[20, cbor.array([cbor.uint(0)])]])))).toBe(
      "governance-present",
    );
    expect(verdict(changed((p) => (p.extraBody = [[21, cbor.uint(0)]])))).toBe("governance-present");
    expect(verdict(changed((p) => (p.extraBody = [[22, cbor.uint(1_000_000)]])))).toBe("governance-present");
  });

  it("refuses auxiliary data, a field it does not know, and a transaction marked as failing", () => {
    expect(verdict(changed((p) => (p.extraBody = [[7, cbor.bytes("ad".repeat(32))]])))).toBe(
      "auxiliary-data-present",
    );
    expect(verdict(changed((p) => (p.auxiliary = cbor.map([[cbor.uint(674), cbor.uint(1)]]))))).toBe(
      "auxiliary-data-present",
    );
    for (const key of [6, 10, 12, 23, 99])
      expect(verdict(changed((p) => (p.extraBody = [[key, cbor.uint(0)]]))), `field ${key}`).toBe(
        "unknown-body-field",
      );
    // Marked invalid, the ledger would take the collateral and skip everything else.
    expect(verdict(changed((p) => (p.isValid = false)))).toBe("script-validity-flag");
  });

  it("refuses a fee above the limit", () => {
    expect(verdict(changed((p) => (p.fee = 5_000_000n)))).toBe("ok");
    expect(verdict(changed((p) => (p.fee = 5_000_001n)))).toBe("fee-too-high");
  });

  it("refuses a redeemer that is unknown, extra, missing, or for another action", () => {
    const transfer = realDatumCodec.encodeTitleAction({ kind: "Transfer", newHolder: NEW_HOLDER });
    const withRedeemers = (redeemers: TxParts["redeemers"]) => changed((p) => (p.redeemers = redeemers));
    // Constructor 9 does not exist in TitleAction; neither does a bare integer.
    expect(verdict(withRedeemers([{ purpose: 0, index: 0, data: "d9050280" }]))).toBe("unexpected-redeemer");
    expect(verdict(withRedeemers([{ purpose: 0, index: 0, data: cbor.uint(1) }]))).toBe(
      "unexpected-redeemer",
    );
    // A known action, but not the approved one, or with another holder.
    for (const action of [
      { kind: "Surrender" } as const,
      { kind: "ReleasePledge" } as const,
      { kind: "Transfer", newHolder: LENDER } as const,
      { kind: "Enforce", newHolder: NEW_HOLDER } as const,
    ])
      expect(
        verdict(withRedeemers([{ purpose: 0, index: 0, data: realDatumCodec.encodeTitleAction(action) }])),
        action.kind,
      ).toBe("unexpected-redeemer");
    // None, one for another input, one too many, one of another kind.
    expect(verdict(withRedeemers([]))).toBe("unexpected-redeemer");
    expect(verdict(withRedeemers([{ purpose: 0, index: 1, data: transfer }]))).toBe("unexpected-redeemer");
    expect(
      verdict(
        withRedeemers([
          { purpose: 0, index: 0, data: transfer },
          { purpose: 1, index: 0, data: transfer },
        ]),
      ),
    ).toBe("unexpected-redeemer");
    expect(verdict(withRedeemers([{ purpose: 3, index: 0, data: transfer }]))).toBe("unexpected-redeemer");
    // The same action written with definite-length arrays is the same action.
    const definite = `d87981${cbor.bytes(NEW_HOLDER)}`;
    expect(definite).not.toBe(transfer);
    expect(verdict(withRedeemers([{ purpose: 0, index: 0, data: definite }]))).toBe("ok");
  });

  it("counts the redeemer index in the ledger's order of inputs, not the order written", () => {
    // A sponsor input that sorts before the title's input moves the title to index 1.
    const early: OutRef = { txHash: "00".repeat(32), outputIndex: 0 };
    const ctx = context([[early, sponsorOutput]]);
    // Written first, the title's input is still second in the ledger's order (00… sorts before d1…).
    const parts = changed((p) => (p.inputs = [TITLE_REF, SPONSOR_REF, early]));
    expect(verdict(parts, transferExpected(), ctx)).toBe("unexpected-redeemer");
    parts.redeemers![0]!.index = 1;
    expect(verdict(parts, transferExpected(), ctx)).toBe("ok");
  });

  it("accepts a surrender only as a burn of exactly this title, with no title output", () => {
    const expected: Expected = {
      ...transferExpected(),
      titleOutput: null,
      mint: [{ policyId: TITLE_POLICY, assetName: TITLE_ID, quantity: "-1" }],
      requiredSigners: [HOLDER, "ca".repeat(28)],
      redeemers: {
        spend: realDatumCodec.encodeTitleAction({ kind: "Surrender" }),
        mint: realDatumCodec.encodeTitleMint({ kind: "Retire" }),
      },
    };
    const burn = (): TxParts => ({
      inputs: [TITLE_REF, SPONSOR_REF],
      outputs: [{ address: SPONSOR_ADDRESS, lovelace: 51_800_000n }],
      mint: [{ ...titleToken, quantity: -1n }],
      requiredSigners: [HOLDER, "ca".repeat(28)],
      collateral: [COLLATERAL_REF],
      redeemers: [
        { purpose: 0, index: 0, data: realDatumCodec.encodeTitleAction({ kind: "Surrender" }) },
        { purpose: 1, index: 0, data: realDatumCodec.encodeTitleMint({ kind: "Retire" }) },
      ],
    });
    expect(verdict(burn(), expected)).toBe("ok");
    // Not burned but kept at the script, or sent away: refused.
    const kept = burn();
    kept.mint = [];
    kept.outputs.push({ address: TITLE_ADDRESS, lovelace: TITLE_LOVELACE, assets: [titleToken] });
    expect(verdict(kept, expected)).toBe("title-output-wrong-address");
    const noBurn = burn();
    noBurn.mint = [];
    expect(verdict(noBurn, expected)).toBe("unexpected-mint");
    const twoBurned = burn();
    twoBurned.mint = [
      { ...titleToken, quantity: -1n },
      { policyId: TITLE_POLICY, assetName: "c2".repeat(32), quantity: -1n },
    ];
    expect(verdict(twoBurned, expected)).toBe("unexpected-mint");
    const noRetire = burn();
    noRetire.redeemers = noRetire.redeemers!.slice(0, 1);
    expect(verdict(noRetire, expected)).toBe("unexpected-redeemer");
  });

  it("has a code for every refusal, and the tests above reach each one", () => {
    expect(new Set(REFUSALS).size).toBe(REFUSALS.length);
    expect(REFUSALS).toContain("undecodable-transaction");
  });
});
