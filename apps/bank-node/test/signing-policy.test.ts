import {
  encodeTitleAction,
  encodeTitleDatum,
  toCbor,
  type Pledge,
  type TitleDatum,
} from "@clearshade/cardano/codecs";
import { describe, expect, it } from "vitest";

import { refKey } from "../src/chain/reader.js";
import {
  checkPledgeTx,
  CLOCK_MARGIN_MS,
  expectedPledgedDatum,
  MAX_VALIDITY_MS,
  VALIDITY_LIMIT_MS,
  REFUSALS,
  type PledgeExpectation,
  type RefusalCode,
} from "../src/policy/signing-policy.js";
import {
  ACTIVE_DATUM,
  COLLATERAL_REF,
  encodeTx,
  HOLDER,
  LENDER,
  NOW_MS,
  PLEDGE,
  pledgeFixture,
  REGISTRY_REF,
  slotAt,
  SPONSOR_ADDRESS,
  SPONSOR_REF,
  STRANGER_ADDRESS,
  TITLE_ADDRESS,
  TITLE_ID,
  TITLE_POLICY,
  TITLE_REF,
  TITLE_UNIT,
  titleUtxo,
  type Cbor,
  type TxModel,
} from "./pledge-fixture.js";

/** The reasons a changed transaction is refused for, sorted. */
function refusals(
  change: (model: TxModel) => void,
  expect_: (expectation: PledgeExpectation) => PledgeExpectation = (expectation) => expectation,
): RefusalCode[] {
  const { model, expectation } = pledgeFixture();
  change(model);
  const verdict = checkPledgeTx(encodeTx(model), expect_(expectation));
  return verdict.ok ? [] : verdict.reasons.map((reason) => reason.code).sort();
}

/** The title output of a model: the first output at the title address. */
const titleOutput = (model: TxModel) => {
  const output = model.outputs.find((candidate) => candidate.address === TITLE_ADDRESS);
  if (!output) throw new Error("the model has no title output");
  return output;
};

const pledgedDatum = (datum: TitleDatum, pledge: Pledge) =>
  toCbor(encodeTitleDatum({ ...datum, status: { kind: "Pledged", pledge } }));

/** Every refusal code a test in this file produced. The last test compares it with the full list. */
const produced = new Set<RefusalCode>();
function expectRefused(found: RefusalCode[], ...expected: RefusalCode[]): void {
  for (const code of found) produced.add(code);
  expect(found).toEqual([...expected].sort());
}

describe("policy_accepts_exact_pledge", () => {
  it("accepts the transaction a correct builder makes, and names its ID and its last slot", () => {
    const { model, expectation } = pledgeFixture();
    const cbor = encodeTx(model);

    const verdict = checkPledgeTx(cbor, expectation);

    expect(verdict).toEqual({
      ok: true,
      txHash: expect.stringMatching(/^[0-9a-f]{64}$/) as string,
      ttlSlot: model.ttl,
    });
  });

  it("accepts it whatever the order of the inputs, the outputs and the required signers", () => {
    const { model, expectation } = pledgeFixture();
    model.outputs.reverse();
    model.requiredSigners.reverse();
    model.inputs.reverse();
    expect(checkPledgeTx(encodeTx(model), expectation).ok).toBe(true);
  });

  it("accepts a title output that holds more ADA than the input, and no network field", () => {
    const { model, expectation } = pledgeFixture();
    titleOutput(model).lovelace += 500_000n;
    model.networkId = undefined;
    expect(checkPledgeTx(encodeTx(model), expectation).ok).toBe(true);
  });

  it("accepts a window that closes one slot before the limit, and a Pledge built for ten minutes", () => {
    const { model, expectation } = pledgeFixture();
    model.ttl = slotAt(NOW_MS + MAX_VALIDITY_MS + CLOCK_MARGIN_MS - 1000);
    expect(checkPledgeTx(encodeTx(model), expectation).ok).toBe(true);
    model.ttl = slotAt(NOW_MS + 10 * 60_000);
    expect(checkPledgeTx(encodeTx(model), expectation).ok).toBe(true);
  });

  it("is refused for nothing at all", () => {
    expect(refusals(() => undefined)).toEqual([]);
  });
});

describe("the inputs", () => {
  it("policy_refuses_wrong_title_input", () => {
    // Another output of the same transaction, which the chain knows and the sponsor owns.
    const other = { txHash: TITLE_REF.txHash, outputIndex: 5 };
    expectRefused(
      refusals(
        (model) => {
          model.inputs = model.inputs.map((input) => (input === TITLE_REF ? other : input));
        },
        (expectation) => ({
          ...expectation,
          resolved: new Map([
            ...expectation.resolved,
            [
              refKey(other),
              { ref: other, address: SPONSOR_ADDRESS, lovelace: 2_000_000n, assets: new Map() },
            ],
          ]),
        }),
      ),
      "wrong_title_input",
      "wrong_redeemer",
    );
  });

  it("refuses when the title has moved to another output since it was verified", () => {
    const moved = titleUtxo(ACTIVE_DATUM, { txHash: "77".repeat(32), outputIndex: 0 });
    // The output the transaction spends is gone: the chain no longer shows it.
    const found = refusals(
      () => undefined,
      (expectation) => ({
        ...expectation,
        title: moved,
        resolved: new Map([...expectation.resolved].filter(([key]) => key !== refKey(TITLE_REF))),
      }),
    );
    expectRefused(found, "wrong_title_input", "unknown_input", "wrong_redeemer");
  });

  it("policy_refuses_extra_script_input", () => {
    const extra = { txHash: "88".repeat(32), outputIndex: 0 };
    expectRefused(
      refusals(
        (model) => {
          model.inputs.push(extra);
        },
        (expectation) => ({
          ...expectation,
          resolved: new Map([
            ...expectation.resolved,
            // Another title, at the title script: spending it would need a redeemer of its own.
            [refKey(extra), { ref: extra, address: TITLE_ADDRESS, lovelace: 2_000_000n, assets: new Map() }],
          ]),
        }),
      ),
      "extra_script_input",
      "foreign_input",
    );
  });

  it("refuses an input that belongs to someone other than the fee sponsor", () => {
    const extra = { txHash: "88".repeat(32), outputIndex: 0 };
    expectRefused(
      refusals(
        (model) => {
          model.inputs.push(extra);
        },
        (expectation) => ({
          ...expectation,
          resolved: new Map([
            ...expectation.resolved,
            [
              refKey(extra),
              { ref: extra, address: STRANGER_ADDRESS, lovelace: 9_000_000n, assets: new Map() },
            ],
          ]),
        }),
      ),
      "foreign_input",
    );
  });

  it("refuses an input the chain does not know", () => {
    expectRefused(
      refusals((model) => {
        model.inputs.push({ txHash: "88".repeat(32), outputIndex: 0 });
      }),
      "unknown_input",
    );
  });

  it("refuses collateral that is not the fee sponsor's, or that holds tokens", () => {
    const strangers = (address: string, assets = new Map<string, bigint>()) =>
      refusals(
        () => undefined,
        (expectation) => ({
          ...expectation,
          resolved: new Map([
            ...expectation.resolved,
            [refKey(COLLATERAL_REF), { ref: COLLATERAL_REF, address, lovelace: 5_000_000n, assets }],
          ]),
        }),
      );
    expectRefused(strangers(STRANGER_ADDRESS), "foreign_collateral");
    expectRefused(strangers(SPONSOR_ADDRESS, new Map([[TITLE_UNIT, 1n]])), "foreign_collateral");
    expectRefused(
      refusals((model) => {
        model.collateralReturn = { address: STRANGER_ADDRESS, lovelace: 4_000_000n };
      }),
      "foreign_collateral",
    );
    expectRefused(
      refusals((model) => {
        model.collateral.push({ txHash: "88".repeat(32), outputIndex: 3 });
      }),
      "unknown_input",
    );
  });

  it("refuses a reference input that is neither the title script nor the registry", () => {
    expectRefused(
      refusals((model) => {
        model.referenceInputs.push({ txHash: "88".repeat(32), outputIndex: 0 });
      }),
      "foreign_reference_input",
    );
    // The registry at another output is another registry.
    expectRefused(
      refusals((model) => {
        model.referenceInputs = [{ ...REGISTRY_REF, outputIndex: 1 }];
      }),
      "foreign_reference_input",
    );
  });

  it("refuses when the chain shows the title is not Active", () => {
    const pledged = titleUtxo({
      ...ACTIVE_DATUM,
      status: { kind: "Pledged", pledge: { ...PLEDGE, lender: "0d".repeat(28) } },
    });
    const { model } = pledgeFixture();
    const { expectation } = pledgeFixture({ title: pledged });
    const verdict = checkPledgeTx(encodeTx(model), expectation);
    if (verdict.ok) throw new Error("accepted");
    expectRefused(verdict.reasons.map((reason) => reason.code).sort(), "title_not_active");
  });
});

describe("the pledge in the datum", () => {
  const withPledge = (pledge: Pledge) => (model: TxModel) => {
    titleOutput(model).datum = pledgedDatum(ACTIVE_DATUM, pledge);
  };

  it("policy_refuses_wrong_lender", () => {
    expectRefused(
      refusals(withPledge({ ...PLEDGE, lender: "0d".repeat(28) })),
      "wrong_lender",
      "datum_bytes_differ",
    );
  });

  it("policy_refuses_wrong_claim_commitment", () => {
    expectRefused(
      refusals(withPledge({ ...PLEDGE, claimCommitment: "0c".repeat(32) })),
      "wrong_claim_commitment",
      "datum_bytes_differ",
    );
  });

  it("policy_refuses_wrong_enforceable_after", () => {
    for (const enforceableAfter of [PLEDGE.enforceableAfter + 1n, PLEDGE.enforceableAfter - 604_800_000n, 0n])
      expectRefused(
        refusals(withPledge({ ...PLEDGE, enforceableAfter })),
        "wrong_enforceable_after",
        "datum_bytes_differ",
      );
  });

  it("refuses a report hash that is not the report this bank verified", () => {
    expectRefused(
      refusals(withPledge({ ...PLEDGE, reportHash: "0a".repeat(32) })),
      "wrong_report_hash",
      "datum_bytes_differ",
    );
  });

  it.each<[string, Partial<TitleDatum>]>([
    ["the holder", { holder: "0b".repeat(28) }],
    ["the carrier", { carrier: "0b".repeat(28) }],
    ["the bill commitment", { blCommitment: "0b".repeat(32) }],
    ["the document commitment", { docCommitment: "0b".repeat(32) }],
  ])("policy_refuses_changed_immutable_fields: %s", (_what, change) => {
    expectRefused(
      refusals((model) => {
        titleOutput(model).datum = pledgedDatum({ ...ACTIVE_DATUM, ...change }, PLEDGE);
      }),
      "changed_immutable_fields",
      "datum_bytes_differ",
    );
  });

  it("refuses a datum of another version: it is not a title datum this bank can read", () => {
    const canonical = expectedPledgedDatum(ACTIVE_DATUM, PLEDGE);
    expect(canonical.startsWith("d8799f01")).toBe(true);
    expectRefused(
      refusals((model) => {
        titleOutput(model).datum = `d8799f02${canonical.slice(8)}`;
      }),
      "datum_unreadable",
    );
  });

  it("refuses a new datum that is not Pledged", () => {
    expectRefused(
      refusals((model) => {
        titleOutput(model).datum = toCbor(encodeTitleDatum(ACTIVE_DATUM));
      }),
      "wrong_status",
      "datum_bytes_differ",
    );
  });

  it("refuses a datum that is not a title datum, or is given by hash", () => {
    expectRefused(
      refusals((model) => {
        titleOutput(model).datum = "d87980";
      }),
      "datum_unreadable",
    );
    expectRefused(
      refusals((model) => {
        const output = titleOutput(model);
        delete output.datum;
        output.datumHash = "0e".repeat(32);
      }),
      "title_output_no_datum",
    );
  });

  it("refuses a datum that says the same thing in other bytes", () => {
    // The same datum with its outer list written with a definite length: the fields are equal
    // and the bytes are not.
    const canonical = expectedPledgedDatum(ACTIVE_DATUM, PLEDGE);
    expect(canonical.startsWith("d8799f")).toBe(true);
    const fields = canonical.slice(6, -2);
    const other = `d87986${fields}`;
    expect(other).not.toBe(canonical);
    expectRefused(
      refusals((model) => {
        titleOutput(model).datum = other;
      }),
      "datum_bytes_differ",
    );
  });
});

describe("the outputs", () => {
  it("policy_refuses_extra_payment_output", () => {
    expectRefused(
      refusals((model) => {
        model.outputs.push({ address: STRANGER_ADDRESS, lovelace: 5_000_000n });
      }),
      "extra_payment_output",
    );
  });

  it("refuses change that carries a token, even to the fee sponsor", () => {
    expectRefused(
      refusals((model) => {
        model.outputs[1] = {
          address: SPONSOR_ADDRESS,
          lovelace: 49_500_000n,
          assets: new Map([["f0".repeat(28) + "aa", 1n]]),
        };
      }),
      "extra_payment_output",
    );
  });

  it("refuses a title sent anywhere but back to the title address", () => {
    expectRefused(
      refusals((model) => {
        titleOutput(model).address = STRANGER_ADDRESS;
      }),
      "title_output_count",
      "extra_payment_output",
    );
    // The title script on mainnet is not the title address either.
    expectRefused(
      refusals((model) => {
        titleOutput(model).address = `71${TITLE_POLICY}`;
      }),
      "title_output_count",
      "extra_payment_output",
      "wrong_network",
    );
  });

  it("refuses two outputs at the title address", () => {
    expectRefused(
      refusals((model) => {
        model.outputs.push({ address: TITLE_ADDRESS, lovelace: 2_000_000n, datum: "d87980" });
      }),
      "title_output_count",
      "title_output_assets",
      "datum_unreadable",
    );
  });

  it("refuses a title output without the token, with another token, or with two", () => {
    const withAssets = (assets: Map<string, bigint>) =>
      refusals((model) => {
        titleOutput(model).assets = assets;
      });
    expectRefused(withAssets(new Map()), "title_output_assets");
    expectRefused(withAssets(new Map([[TITLE_POLICY + "0f".repeat(32), 1n]])), "title_output_assets");
    expectRefused(withAssets(new Map([[TITLE_UNIT, 2n]])), "title_output_assets");
    expectRefused(
      withAssets(
        new Map([
          [TITLE_UNIT, 1n],
          ["f0".repeat(28) + "aa", 7n],
        ]),
      ),
      "title_output_assets",
    );
  });

  it("refuses a title output with less ADA than the input, or with a script attached", () => {
    expectRefused(
      refusals((model) => {
        titleOutput(model).lovelace -= 1n;
      }),
      "title_output_ada",
    );
    expectRefused(
      refusals((model) => {
        titleOutput(model).scriptRef = true;
      }),
      "title_output_script_ref",
    );
  });
});

describe("what may not ride along", () => {
  it("policy_refuses_mint", () => {
    expectRefused(
      refusals((model) => {
        model.mint = new Map([[TITLE_POLICY + "0f".repeat(32), 1n]]);
      }),
      "mint_present",
    );
    // A burn is a mint too.
    expectRefused(
      refusals((model) => {
        model.mint = new Map([[TITLE_UNIT, -1n]]);
      }),
      "mint_present",
    );
  });

  it("refuses a mint, a withdrawal or a certificate field that is there but empty", () => {
    // The ledger refuses these too. A reader that counted entries would see nothing to refuse.
    const withField = (field: number, value: Cbor) =>
      refusals((model) => {
        model.extraBody = new Map([[field, value]]);
      });
    expectRefused(withField(9, new Map()), "mint_present");
    expectRefused(withField(5, new Map()), "withdrawals_present");
    expectRefused(withField(4, []), "certificates_present");
    expectRefused(withField(4, { tag: 258, value: [] }), "certificates_present");
  });

  it("refuses withdrawals, certificates, governance fields and metadata", () => {
    expectRefused(
      refusals((model) => {
        model.withdrawals = 1;
      }),
      "withdrawals_present",
    );
    expectRefused(
      refusals((model) => {
        model.certificates = 1;
      }),
      "certificates_present",
    );
    for (const field of [19, 20, 21, 22])
      expectRefused(
        refusals((model) => {
          model.extraBody = new Map([[field, field === 19 || field === 20 ? new Map() : 1_000_000]]);
        }),
        "governance_present",
      );
    expectRefused(
      refusals((model) => {
        model.metadata = true;
      }),
      "metadata_present",
    );
  });

  it("refuses a body field the ledger does not define, and a transaction that is not one", () => {
    expectRefused(
      refusals((model) => {
        model.extraBody = new Map([[23, 1]]);
      }),
      "undecodable",
    );
    const { expectation } = pledgeFixture();
    for (const cbor of [
      "",
      "00",
      "84a0",
      "zz",
      encodeTx(pledgeFixture().model).slice(0, -2),
      `${encodeTx(pledgeFixture().model)}00`,
    ]) {
      const verdict = checkPledgeTx(cbor, expectation);
      expect(verdict.ok).toBe(false);
      if (!verdict.ok) expect(verdict.reasons.map((reason) => reason.code)).toEqual(["undecodable"]);
    }
  });
});

describe("the redeemer and the signers", () => {
  const redeemer = (action: Parameters<typeof encodeTitleAction>[0]) => toCbor(encodeTitleAction(action));

  it("policy_refuses_wrong_redeemer", () => {
    const withRedeemer = (data: string) =>
      refusals((model) => {
        const [first] = model.redeemers;
        if (first) first.data = data;
      });
    // Another action altogether: giving the title away.
    expectRefused(withRedeemer(redeemer({ kind: "Transfer", newHolder: "0d".repeat(28) })), "wrong_redeemer");
    expectRefused(withRedeemer(redeemer({ kind: "Surrender" })), "wrong_redeemer");
    // Pledge, with another pledge than the datum's.
    expectRefused(
      withRedeemer(redeemer({ kind: "Pledge", pledge: { ...PLEDGE, lender: "0d".repeat(28) } })),
      "wrong_redeemer",
    );
    expectRefused(
      withRedeemer(
        redeemer({ kind: "Pledge", pledge: { ...PLEDGE, enforceableAfter: PLEDGE.enforceableAfter + 1n } }),
      ),
      "wrong_redeemer",
    );
  });

  it("refuses a redeemer on another input, of another purpose, a second one, or none", () => {
    expectRefused(
      refusals((model) => {
        const [first] = model.redeemers;
        if (first) first.index = first.index === 0 ? 1 : 0;
      }),
      "wrong_redeemer",
    );
    expectRefused(
      refusals((model) => {
        const [first] = model.redeemers;
        if (first) first.tag = 1;
      }),
      "wrong_redeemer",
    );
    expectRefused(
      refusals((model) => {
        model.redeemers.push({ tag: 1, index: 0, data: "d87980" });
      }),
      "wrong_redeemer",
    );
    expectRefused(
      refusals((model) => {
        model.redeemers = [];
      }),
      "wrong_redeemer",
    );
  });

  it("refuses required signers that are not exactly the holder and the one-time key", () => {
    const withSigners = (signers: string[]) =>
      refusals((model) => {
        model.requiredSigners = signers;
      });
    expectRefused(withSigners([HOLDER]), "wrong_required_signers");
    expectRefused(withSigners([LENDER]), "wrong_required_signers");
    expectRefused(withSigners([]), "wrong_required_signers");
    expectRefused(withSigners([HOLDER, LENDER, "0d".repeat(28)]), "wrong_required_signers");
    expectRefused(withSigners([HOLDER, "0d".repeat(28)]), "wrong_required_signers");
    // The same signer twice is not a set of signers: the reader refuses it before the policy looks.
    expectRefused(withSigners([HOLDER, HOLDER]), "undecodable");
  });
});

describe("the network and the window", () => {
  it("policy_refuses_wrong_network", () => {
    expectRefused(
      refusals((model) => {
        model.networkId = 1;
      }),
      "wrong_network",
    );
    // Mainnet addresses, with no network field to say so.
    expectRefused(
      refusals((model) => {
        model.networkId = undefined;
        model.outputs[1] = { address: `01${SPONSOR_ADDRESS.slice(2)}`, lovelace: 49_500_000n };
      }),
      "wrong_network",
      "extra_payment_output",
    );
    expectRefused(
      refusals((model) => {
        model.collateralReturn = { address: `01${SPONSOR_ADDRESS.slice(2)}`, lovelace: 4_000_000n };
      }),
      "wrong_network",
      "foreign_collateral",
    );
  });

  it("policy_refuses_missing_upper_bound", () => {
    expectRefused(
      refusals((model) => {
        model.ttl = undefined;
      }),
      "missing_upper_bound",
    );
  });

  it("policy_refuses_validity_longer_than_10_minutes", () => {
    const withTtl = (ms: number) =>
      refusals((model) => {
        model.ttl = slotAt(ms);
      });
    // One slot past ten minutes and the clock margin.
    expectRefused(withTtl(NOW_MS + MAX_VALIDITY_MS + CLOCK_MARGIN_MS + 1000), "validity_too_long");
    // A Pledge valid for eleven minutes: the two-hour limit is a release's, and no other action's.
    expectRefused(withTtl(NOW_MS + 11 * 60_000), "validity_too_long");
    expect(VALIDITY_LIMIT_MS).toEqual({ default: 600_000, confirmRelease: 7_200_000 });
    expect(Object.isFrozen(VALIDITY_LIMIT_MS)).toBe(true);
    expectRefused(withTtl(NOW_MS + 24 * 3_600_000), "validity_too_long");
    expectRefused(
      refusals((model) => {
        model.ttl = Number.MAX_SAFE_INTEGER;
      }),
      "validity_too_long",
    );
    expect(MAX_VALIDITY_MS).toBe(600_000);
    expect(CLOCK_MARGIN_MS).toBe(60_000);
  });
});

describe("the policy as a whole", () => {
  it("reports every reason at once, each with a sentence", () => {
    const { model, expectation } = pledgeFixture();
    model.mint = new Map([[TITLE_UNIT, 1n]]);
    model.ttl = undefined;
    model.outputs.push({ address: STRANGER_ADDRESS, lovelace: 1_000_000n });
    const verdict = checkPledgeTx(encodeTx(model), expectation);
    if (verdict.ok) throw new Error("accepted");
    expect(verdict.reasons.map((reason) => reason.code).sort()).toEqual([
      "extra_payment_output",
      "mint_present",
      "missing_upper_bound",
    ]);
    for (const reason of verdict.reasons) expect(reason.message).toBe(REFUSALS[reason.code]);
  });

  it("has a test that produces every refusal it can give", () => {
    // The five that no Pledge can get belong to the later actions and to the token moves;
    // title-actions.test.ts produces each of them.
    const later: RefusalCode[] = [
      "wrong_title_status",
      "valid_past_expiry",
      "starts_before_enforceable_after",
      "wrong_mint",
      "wrong_recipient_output",
    ];
    expect([...produced].sort()).toEqual(
      (Object.keys(REFUSALS) as RefusalCode[]).filter((code) => !later.includes(code)).sort(),
    );
  });

  it("takes no option that could switch a check off", () => {
    // The expectation is facts only: nothing in it is a flag, a mode or a list of exceptions.
    const { expectation } = pledgeFixture();
    expect(Object.keys(expectation).sort()).toEqual([
      "allowedReferenceInputs",
      "feeSponsorAddress",
      "nowMs",
      "pledge",
      "resolved",
      "slotConfig",
      "title",
      "titleUnit",
    ]);
    expect(checkPledgeTx.length).toBe(2);
    void TITLE_ID;
    void SPONSOR_REF;
  });
});
