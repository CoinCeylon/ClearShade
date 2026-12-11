import type { MeshTxBuilder } from "@meshsdk/core";
import { beforeAll, describe, expect, it } from "vitest";

import {
  encodeOutputReference,
  encodeTitleAction,
  encodeTitleMint,
  enterpriseKeyAddress,
  ScriptEvaluationError,
  type PlutusJson,
  type SaleTerms,
  type TitleDatum,
  type Validity,
} from "../src/index.js";
import {
  contracts,
  payerWallet,
  scene,
  SET_UP_LIMIT_MS,
  sponsorKey,
  strangerKey,
  TIP,
  TITLE_ID,
  TITLE_REF,
  titleUtxo,
  TUSD,
  warmUpBuilders,
} from "./chain-fixture.js";
import {
  atomicSwapTerms,
  atomicSwapTermsUnpledged,
  bankC,
  bankConfirmedTerms,
  carrier,
  exporter,
  importer,
  lender,
  lenderAmount,
  listingExpiresAt,
  paymentRef,
  pledge,
  price,
  registryDatum,
  titleActive,
  titleListedBankConfirmed,
  titleListedSwapPledged,
  titleListedSwapUnpledged,
  titlePledged,
} from "./fixtures.js";
import { range, rawSpend } from "./raw.js";

/*
 * What the title validator itself refuses, for List, CancelListing, Buy, ConfirmRelease and
 * Surrender. The builders never build these transactions: their own checks stop the request
 * first. Here each is assembled by hand, without those checks, and evaluated by the real
 * validator, which Mesh runs on this machine.
 *
 * Every refusal stands beside a transaction that differs in the one thing named and that the
 * validator accepts, so that no refusal can be the fault of the hand-made transaction.
 * The rules are those of contracts/cardano/lib/clearshade/title_rules.ak.
 */

beforeAll(warmUpBuilders, SET_UP_LIMIT_MS);

/** Sun 13 Dec 2026 00:00:00 UTC, the fixtures' `expires_at`, begins this Preprod slot. */
const EXPIRY_SLOT = 86_400 + (1_797_120_000 - 1_655_769_600);

const accepted = (run: Promise<unknown>) => expect(run).resolves.toBeDefined();
const refused = (run: Promise<unknown>) => expect(run).rejects.toThrow(ScriptEvaluationError);

const lenderAddress = enterpriseKeyAddress(lender);
const sellerAddress = enterpriseKeyAddress(exporter);
const tag = encodeOutputReference(TITLE_REF);

describe("List", () => {
  const listed = (pledged: boolean, terms: SaleTerms): TitleDatum => ({
    ...titleActive,
    status: { kind: "Listed", pledge: pledged ? pledge : null, terms },
  });
  type Listing = {
    from?: TitleDatum;
    terms?: SaleTerms;
    next?: TitleDatum;
    signers?: string[];
    validity?: Validity;
    registry?: boolean;
  };
  /** A List of a pledged title for an atomic swap, signed by the holder and the lender, unless told otherwise. */
  function list(options: Listing = {}) {
    const from = options.from ?? titlePledged;
    const terms = options.terms ?? atomicSwapTerms;
    const { ctx } = scene({ title: titleUtxo(from) });
    return rawSpend(ctx, {
      redeemer: encodeTitleAction({ kind: "List", terms }),
      next: options.next ?? listed(from.status.kind === "Pledged", terms),
      signers: options.signers ?? [exporter, lender],
      ...(options.validity ? { validity: options.validity } : {}),
      ...(options.registry ? { registry: true } : {}),
    });
  }

  it("accepts the listing of a pledged title that the holder and the lender sign", async () => {
    await accepted(list());
  });

  it("refuses the listing of a pledged title without the lender's signature, or without the holder's", async () => {
    await refused(list({ signers: [exporter] }));
    await refused(list({ signers: [lender] }));
  });

  it("refuses a listing that drops the pledge, or changes it", async () => {
    await refused(list({ next: listed(false, atomicSwapTerms) }));
    await refused(
      list({
        next: {
          ...titleActive,
          status: { kind: "Listed", pledge: { ...pledge, lender: strangerKey }, terms: atomicSwapTerms },
        },
      }),
    );
  });

  it("accepts a lender's amount of 0 on a pledged title when the lender signs, and refuses it without", async () => {
    const terms: SaleTerms = {
      ...atomicSwapTerms,
      settlement: { kind: "AtomicSwap", price, lenderAmount: 0n },
    };
    await accepted(list({ terms }));
    await refused(list({ terms, signers: [exporter] }));
  });

  it("refuses a lender's amount on a title that is not pledged", async () => {
    await accepted(list({ from: titleActive, terms: atomicSwapTermsUnpledged, signers: [exporter] }));
    await refused(list({ from: titleActive, terms: atomicSwapTerms, signers: [exporter] }));
  });

  it("refuses a price of 0, and a lender's amount above the price", async () => {
    const swap = (amount: bigint, share: bigint): SaleTerms => ({
      ...atomicSwapTerms,
      settlement: { kind: "AtomicSwap", price: amount, lenderAmount: share },
    });
    await refused(list({ terms: swap(0n, 0n) }));
    await refused(list({ terms: swap(10n, 11n) }));
    await accepted(list({ terms: swap(10n, 10n) }));
  });

  it("refuses a listing whose buyer is the holder", async () => {
    await refused(list({ terms: { ...atomicSwapTerms, buyer: exporter } }));
  });

  it("refuses a listing whose range ends after the expiry, and accepts one that ends at it", async () => {
    // The upper bound is exclusive: a range that ends at the slot beginning at expires_at is
    // over before the expiry. The builders stop one slot earlier still.
    const from = EXPIRY_SLOT - 100;
    await accepted(list({ validity: range(from, EXPIRY_SLOT) }));
    await refused(list({ validity: range(from, EXPIRY_SLOT + 1) }));
  });

  it("refuses a bank-confirmed listing whose buyer's bank is not a registry bank, or that does not read the registry", async () => {
    await accepted(list({ terms: bankConfirmedTerms, registry: true }));
    const notABank: SaleTerms = {
      ...bankConfirmedTerms,
      settlement: { kind: "BankConfirmed", buyerBank: strangerKey, termsHash: "74".repeat(32) },
    };
    await refused(list({ terms: notABank, registry: true }));
    await refused(list({ terms: bankConfirmedTerms }));
  });

  it("refuses the listing of a title that is already listed", async () => {
    await refused(list({ from: titleListedSwapPledged, next: titleListedSwapPledged }));
  });
});

describe("Buy", () => {
  type Payment = { address: string; quantity: bigint; tag: PlutusJson | null };
  type Purchase = {
    datum?: TitleDatum;
    payments?: Payment[];
    signers?: string[];
    validity?: Validity;
    next?: TitleDatum;
    tusd?: bigint;
  };
  const exact: Payment[] = [
    { address: lenderAddress, quantity: lenderAmount, tag },
    { address: sellerAddress, quantity: price - lenderAmount, tag },
  ];
  /** A Buy of the pledged listing paid for by the importer, with the given payments. */
  function buy(options: Purchase = {}) {
    const datum = options.datum ?? titleListedSwapPledged;
    const payer = payerWallet(importer, options.tusd ?? price * 2n);
    const { ctx } = scene({ title: titleUtxo(datum) });
    return rawSpend(ctx, {
      redeemer: encodeTitleAction({ kind: "Buy" }),
      next: options.next ?? { ...datum, holder: importer, status: { kind: "Active" } },
      signers: options.signers ?? [importer],
      ...(options.validity ? { validity: options.validity } : {}),
      funding: { address: payer.address, utxos: payer.utxos, collateral: payer.collateral },
      more: (tx: MeshTxBuilder) => {
        for (const payment of options.payments ?? exact) {
          tx.txOut(payment.address, [{ unit: TUSD, quantity: payment.quantity.toString() }]);
          if (payment.tag !== null) tx.txOutInlineDatumValue(payment.tag, "JSON");
        }
      },
    });
  }

  it("accepts the purchase that pays the lender and the seller exactly, each tagged with the title", async () => {
    await accepted(buy());
  });

  it("refuses a purchase at or after expires_at, and accepts one whose range ends at it", async () => {
    const from = EXPIRY_SLOT - 100;
    // Exclusive upper bound: ending at the slot that begins at expires_at means over before it.
    await accepted(buy({ validity: range(from, EXPIRY_SLOT) }));
    await refused(buy({ validity: range(from, EXPIRY_SLOT + 1) }));
    await refused(buy({ validity: range(EXPIRY_SLOT + 10, EXPIRY_SLOT + 600) }));
  });

  it("refuses an expiry one millisecond before a slot start when the range ends at that slot", async () => {
    // expires_at is 1 ms before slot S begins: a range ending at S ends 1 ms too late.
    const terms: SaleTerms = { ...atomicSwapTerms, expiresAt: listingExpiresAt - 1n };
    const datum: TitleDatum = { ...titleListedSwapPledged, status: { kind: "Listed", pledge, terms } };
    const from = EXPIRY_SLOT - 100;
    await refused(buy({ datum, validity: range(from, EXPIRY_SLOT) }));
    await accepted(buy({ datum, validity: range(from, EXPIRY_SLOT - 1) }));
  });

  it("refuses a purchase that underpays the lender by one unit, or the seller by one unit", async () => {
    await refused(
      buy({ payments: [{ ...exact[0], quantity: lenderAmount - 1n } as Payment, exact[1] as Payment] }),
    );
    await refused(
      buy({
        payments: [exact[0] as Payment, { ...exact[1], quantity: price - lenderAmount - 1n } as Payment],
      }),
    );
  });

  it("accepts a purchase that overpays", async () => {
    await accepted(
      buy({
        payments: [
          { ...exact[0], quantity: lenderAmount + 5n } as Payment,
          { ...exact[1], quantity: price - lenderAmount + 5n } as Payment,
        ],
      }),
    );
  });

  it("refuses a purchase that pays the lender and the seller in one merged output", async () => {
    // The whole price to the seller: the lender has no output of its own.
    await refused(buy({ payments: [{ address: sellerAddress, quantity: price, tag }] }));
    // The whole price to the lender: the seller has none.
    await refused(buy({ payments: [{ address: lenderAddress, quantity: price, tag }] }));
  });

  it("refuses a share split over two outputs to the same party", async () => {
    const half = lenderAmount / 2n;
    await refused(
      buy({
        payments: [
          { address: lenderAddress, quantity: half, tag },
          { address: lenderAddress, quantity: lenderAmount - half, tag },
          exact[1] as Payment,
        ],
      }),
    );
  });

  it("refuses a payment without the title's out-ref as its datum, or with another title's", async () => {
    const other = encodeOutputReference({ ...TITLE_REF, outputIndex: TITLE_REF.outputIndex + 1 });
    await refused(buy({ payments: [{ ...exact[0], tag: null } as Payment, exact[1] as Payment] }));
    await refused(buy({ payments: [exact[0] as Payment, { ...exact[1], tag: null } as Payment] }));
    await refused(buy({ payments: [{ ...exact[0], tag: other } as Payment, exact[1] as Payment] }));
  });

  it("refuses a purchase the buyer did not sign", async () => {
    await refused(buy({ signers: [exporter] }));
    await refused(buy({ signers: [lender, exporter, sponsorKey] }));
  });

  it("refuses a purchase that leaves the pledge on the title, or gives it to another key", async () => {
    await refused(buy({ next: { ...titlePledged, holder: importer } }));
    await refused(buy({ next: { ...titleActive, holder: strangerKey } }));
  });

  it("refuses the purchase of a bank-confirmed listing", async () => {
    await refused(buy({ datum: titleListedBankConfirmed }));
  });

  it("accepts an unpledged purchase with one payment to the seller, and refuses it one unit short", async () => {
    const seller = (quantity: bigint): Payment[] => [{ address: sellerAddress, quantity, tag }];
    await accepted(buy({ datum: titleListedSwapUnpledged, payments: seller(price) }));
    await refused(buy({ datum: titleListedSwapUnpledged, payments: seller(price - 1n) }));
  });
});

describe("CancelListing", () => {
  type Cancellation = { datum?: TitleDatum; next?: TitleDatum; signers?: string[]; validity?: Validity };
  function cancel(options: Cancellation = {}) {
    const datum = options.datum ?? titleListedSwapPledged;
    const { ctx } = scene({ title: titleUtxo(datum) });
    return rawSpend(ctx, {
      redeemer: encodeTitleAction({ kind: "CancelListing" }),
      next: options.next ?? titlePledged,
      signers: options.signers ?? [exporter],
      ...(options.validity ? { validity: options.validity } : {}),
    });
  }

  it("accepts the holder alone on a pledged listing, and the lender alone: the rules ask for either", async () => {
    await accepted(cancel({ signers: [exporter] }));
    await accepted(cancel({ signers: [lender] }));
  });

  it("refuses anyone else before the expiry", async () => {
    for (const signers of [[strangerKey], [importer], [sponsorKey], []]) await refused(cancel({ signers }));
  });

  it("refuses a cancellation that drops the pledge, changes it, or changes the holder", async () => {
    await refused(cancel({ next: titleActive }));
    await refused(
      cancel({
        next: { ...titlePledged, status: { kind: "Pledged", pledge: { ...pledge, lender: strangerKey } } },
      }),
    );
    await refused(cancel({ next: { ...titlePledged, holder: importer } }));
  });

  it("refuses a cancellation that leaves an unpledged title Pledged", async () => {
    await accepted(cancel({ datum: titleListedSwapUnpledged, next: titleActive }));
    await refused(cancel({ datum: titleListedSwapUnpledged, next: titlePledged }));
  });

  it("by anyone: refuses a range that starts at exactly expires_at, and accepts the next slot", async () => {
    // The lower bound is inclusive: the slot that begins at expires_at is not after it.
    await refused(cancel({ signers: [], validity: range(EXPIRY_SLOT, EXPIRY_SLOT + 1800) }));
    await accepted(cancel({ signers: [], validity: range(EXPIRY_SLOT + 1, EXPIRY_SLOT + 1800) }));
    await refused(cancel({ signers: [], validity: range(EXPIRY_SLOT - 1, EXPIRY_SLOT + 1800) }));
  });

  it("by anyone: accepts the slot that begins one millisecond after expires_at", async () => {
    // expires_at is 1 ms before slot S begins: slot S already starts after it.
    const terms: SaleTerms = { ...atomicSwapTerms, expiresAt: listingExpiresAt - 1n };
    const datum: TitleDatum = { ...titleListedSwapPledged, status: { kind: "Listed", pledge, terms } };
    await accepted(cancel({ datum, signers: [], validity: range(EXPIRY_SLOT, EXPIRY_SLOT + 1800) }));
    await refused(cancel({ datum, signers: [], validity: range(EXPIRY_SLOT - 1, EXPIRY_SLOT + 1800) }));
  });

  it("refuses the cancellation of a title that is not listed", async () => {
    await refused(cancel({ datum: titlePledged, next: titlePledged }));
  });
});

describe("ConfirmRelease", () => {
  const released: TitleDatum = { ...titleListedBankConfirmed, holder: importer, status: { kind: "Active" } };
  type Release = {
    datum?: TitleDatum;
    next?: TitleDatum;
    signers?: string[];
    validity?: Validity;
    registry?: boolean;
    banks?: string[];
    reference?: string;
  };
  function confirm(options: Release = {}) {
    const datum = options.datum ?? titleListedBankConfirmed;
    const { ctx } = scene({
      title: titleUtxo(datum),
      ...(options.banks ? { registry: { ...registryDatum, banks: options.banks } } : {}),
    });
    return rawSpend(ctx, {
      redeemer: encodeTitleAction({ kind: "ConfirmRelease", paymentRef: options.reference ?? paymentRef }),
      next: options.next ?? released,
      signers: options.signers ?? [bankC, exporter, lender],
      ...(options.validity ? { validity: options.validity } : {}),
      registry: options.registry ?? true,
    });
  }

  it("accepts the release that the buyer's bank, the holder and the lender sign; the buyer need not", async () => {
    await accepted(confirm());
  });

  it("refuses a release without the buyer's bank, without the holder, or without the lender", async () => {
    await refused(confirm({ signers: [exporter, lender] }));
    await refused(confirm({ signers: [bankC, lender] }));
    await refused(confirm({ signers: [bankC, exporter] }));
  });

  it("refuses a release signed by the buyer in place of the holder", async () => {
    await refused(confirm({ signers: [bankC, importer, lender] }));
  });

  it("refuses a release when the buyer's bank is not a bank in the registry, or the registry is not read", async () => {
    await refused(confirm({ banks: [lender] }));
    await refused(confirm({ registry: false }));
  });

  it("asks no lender for a listing that is not pledged", async () => {
    const datum: TitleDatum = {
      ...titleActive,
      status: { kind: "Listed", pledge: null, terms: bankConfirmedTerms },
    };
    const next: TitleDatum = { ...titleActive, holder: importer };
    await accepted(confirm({ datum, next, signers: [bankC, exporter] }));
    await refused(confirm({ datum, next, signers: [bankC] }));
  });

  it("refuses a release whose range ends after the expiry", async () => {
    const from = EXPIRY_SLOT - 100;
    await accepted(confirm({ validity: range(from, EXPIRY_SLOT) }));
    await refused(confirm({ validity: range(from, EXPIRY_SLOT + 1) }));
  });

  it("refuses a payment reference that is not 32 bytes", async () => {
    // The codec would refuse to encode this; the validator is given it as raw data.
    const short = (bytes: number) => {
      const { ctx } = scene({ title: titleUtxo(titleListedBankConfirmed) });
      return rawSpend(ctx, {
        redeemer: { constructor: 7, fields: [{ bytes: "9a".repeat(bytes) }] },
        next: released,
        signers: [bankC, exporter, lender],
        registry: true,
      });
    };
    await accepted(short(32));
    await refused(short(31));
    await refused(short(33));
  });

  it("refuses the release of an atomic-swap listing, and a release that keeps the pledge", async () => {
    await refused(
      confirm({
        datum: titleListedSwapPledged,
        next: { ...titleListedSwapPledged, holder: importer, status: { kind: "Active" } },
      }),
    );
    await refused(confirm({ next: { ...titlePledged, holder: importer } }));
  });
});

describe("Surrender", () => {
  const titleUnit = `${contracts.title.policyId}${TITLE_ID}`;
  /** Burns `quantity` of the title `name` through the title's reference script. */
  const burn = (tx: MeshTxBuilder, quantity = "-1", name = TITLE_ID) => {
    const { referenceScript, scriptSize, policyId } = contracts.title;
    tx.mintPlutusScriptV3()
      .mint(quantity, policyId, name)
      .mintTxInReference(referenceScript.txHash, referenceScript.outputIndex, String(scriptSize), policyId)
      .mintRedeemerValue(encodeTitleMint({ kind: "Retire" }), "JSON");
  };
  type Ending = { datum?: TitleDatum; signers?: string[]; more?: (tx: MeshTxBuilder) => void };
  function surrender(options: Ending = {}) {
    const { ctx } = scene({ title: titleUtxo(options.datum ?? titleActive) });
    return rawSpend(ctx, {
      redeemer: encodeTitleAction({ kind: "Surrender" }),
      next: null,
      signers: options.signers ?? [exporter, carrier],
      more: options.more ?? ((tx) => burn(tx)),
    });
  }

  it("accepts the surrender that burns the title, signed by the holder and the carrier", async () => {
    await accepted(surrender());
  });

  it("refuses a surrender that burns nothing: the token cannot leave the contract unburned", async () => {
    // The token would go to the holder's own wallet.
    await refused(surrender({ more: (tx) => tx.txOut(sellerAddress, [{ unit: titleUnit, quantity: "1" }]) }));
  });

  it("refuses a surrender without the holder's signature, or without the carrier's", async () => {
    await refused(surrender({ signers: [carrier] }));
    await refused(surrender({ signers: [exporter] }));
    await refused(surrender({ signers: [exporter, strangerKey] }));
  });

  it("refuses the surrender of a pledged title, and of a listed one, whoever signs", async () => {
    await refused(surrender({ datum: titlePledged }));
    await refused(surrender({ datum: titlePledged, signers: [exporter, carrier, lender] }));
    await refused(surrender({ datum: titleListedSwapUnpledged }));
  });

  it("refuses a surrender that keeps the title at the title script instead of burning it", async () => {
    const { ctx } = scene({ title: titleUtxo(titleActive) });
    await refused(
      rawSpend(ctx, {
        redeemer: encodeTitleAction({ kind: "Surrender" }),
        // A continuing output with the token, as any other spend would make.
        next: titleActive,
        signers: [exporter, carrier],
      }),
    );
  });

  it("does not itself refuse an output without the token at the title script; the builder's own check does", async () => {
    // The token is burned, so what is left at the script is an output anyone could have made:
    // it holds no title. The validator has no rule against it; `buildSurrender` never makes one,
    // and its check on the built transaction refuses one (built-tx-check.test.ts).
    await accepted(
      surrender({
        more: (tx) => {
          burn(tx);
          tx.txOut(contracts.title.address, [{ unit: "lovelace", quantity: "2000000" }]);
        },
      }),
    );
  });

  it("refuses two titles surrendered in one transaction: each wants the mint to burn its token alone", async () => {
    const secondId = "77".repeat(32);
    const second = titleUtxo(titleActive, {
      titleId: secondId,
      ref: { txHash: "c4".repeat(32), outputIndex: 0 },
    });
    const { ctx } = scene({ title: titleUtxo(titleActive), extra: [second] });
    const { referenceScript, scriptSize, policyId } = contracts.title;
    await refused(
      rawSpend(ctx, {
        redeemer: encodeTitleAction({ kind: "Surrender" }),
        next: null,
        signers: [exporter, carrier],
        more: (tx) => {
          tx.spendingPlutusScriptV3()
            .txIn(
              second.input.txHash,
              second.input.outputIndex,
              second.output.amount,
              second.output.address,
              0,
            )
            .txInInlineDatumPresent()
            .txInRedeemerValue(encodeTitleAction({ kind: "Surrender" }), "JSON")
            .spendingTxInReference(
              referenceScript.txHash,
              referenceScript.outputIndex,
              String(scriptSize),
              policyId,
            );
          tx.inputForEvaluation(second);
          // One mint entry for the policy, two tokens burned.
          tx.mintPlutusScriptV3()
            .mint("-1", policyId, TITLE_ID)
            .mintTxInReference(
              referenceScript.txHash,
              referenceScript.outputIndex,
              String(scriptSize),
              policyId,
            )
            .mintRedeemerValue(encodeTitleMint({ kind: "Retire" }), "JSON")
            .mintPlutusScriptV3()
            .mint("-1", policyId, secondId)
            .mintTxInReference(
              referenceScript.txHash,
              referenceScript.outputIndex,
              String(scriptSize),
              policyId,
            )
            .mintRedeemerValue(encodeTitleMint({ kind: "Retire" }), "JSON");
        },
      }),
    );
  });

  it("keeps the tip of this file's chain where the other tests expect it", () => {
    expect(TIP).toBeLessThan(EXPIRY_SLOT);
  });
});
