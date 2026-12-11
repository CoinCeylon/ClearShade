import { buildPledge, buildTransfer, PREPROD_SLOT_CONFIG, slotToPosixMs } from "@clearshade/cardano";
import { decodeTitleDatum, fromCbor, type Pledge, type TitleDatum } from "@clearshade/cardano/codecs";
import { beforeAll, describe, expect, it } from "vitest";

import {
  contracts,
  scene,
  SET_UP_LIMIT_MS,
  TITLE_ID,
  titleUtxo,
  warmUpBuilders,
  type FakeChain,
  type Scene,
} from "../../../packages/cardano/test/chain-fixture.js";
import { addressHex } from "../src/chain/address.js";
import { refKey, type ChainUtxo, type TitleUtxo } from "../src/chain/reader.js";
import { decodeTx } from "../src/chain/tx-decode.js";
import { checkPledgeTx, type PledgeExpectation } from "../src/policy/signing-policy.js";

/*
 * The signing policy against a Pledge built by the REAL builder (issue #32, step 1).
 *
 * signing-policy.test.ts checks the policy on transactions this package encodes by hand. Here the
 * transaction is what the platform will send: built by `buildPledge` of @clearshade/cardano with
 * Mesh, on the builders' own chain in memory (the real validators with made-up parameters,
 * evaluated on this machine). The bank works out its expectation from the chain, as the saga's
 * step 8 does, and the policy must accept the transaction unchanged.
 *
 * No network, no key: every key hash is a constant, and nothing here signs.
 */
const CARRIER = `ca${"00".repeat(26)}01`;
const HOLDER = `e1${"00".repeat(26)}02`;
const LENDER = `1d${"00".repeat(26)}04`;
const WEEK = 7 * 24 * 60 * 60 * 1000;

const active: TitleDatum = {
  version: 1n,
  carrier: CARRIER,
  blCommitment: "b1".repeat(32),
  docCommitment: "d0".repeat(32),
  holder: HOLDER,
  status: { kind: "Active" },
};
const pledge: Pledge = {
  lender: LENDER,
  claimCommitment: "c1".repeat(32),
  reportHash: "4e".repeat(32),
  enforceableAfter: 1_797_465_600_000n,
};

type MeshUtxo = FakeChain["utxos"][number];

/** An output of the builders' chain as the bank's chain reader would give it. */
function chainUtxo(utxo: MeshUtxo): ChainUtxo {
  return {
    ref: { txHash: utxo.input.txHash, outputIndex: utxo.input.outputIndex },
    address: addressHex(utxo.output.address),
    lovelace: BigInt(utxo.output.amount.find((held) => held.unit === "lovelace")?.quantity ?? "0"),
    assets: new Map(
      utxo.output.amount
        .filter((held) => held.unit !== "lovelace")
        .map((held) => [held.unit, BigInt(held.quantity)]),
    ),
  };
}

/** What the bank expects, worked out from the chain and from what it approved: never from the transaction. */
function expectation(built: Scene, txCbor: string, approved: Pledge = pledge): PledgeExpectation {
  const unit = `${contracts.title.policyId}${TITLE_ID}`;
  const titleOutput = built.chain.utxos.find((utxo) => utxo.output.amount.some((held) => held.unit === unit));
  if (titleOutput === undefined) throw new Error("the test chain has no title");
  const datumCbor = titleOutput.output.plutusData ?? "";
  const title: TitleUtxo = {
    ...chainUtxo(titleOutput),
    datum: decodeTitleDatum(fromCbor(datumCbor)),
    datumCbor,
  };
  // Every input and collateral input, as the chain shows it.
  const tx = decodeTx(txCbor);
  const resolved = new Map<string, ChainUtxo>();
  for (const ref of [...tx.inputs, ...tx.collateral]) {
    const found = built.chain.utxos.find(
      (utxo) => utxo.input.txHash === ref.txHash && utxo.input.outputIndex === ref.outputIndex,
    );
    if (found !== undefined) resolved.set(refKey(ref), chainUtxo(found));
  }
  return {
    // The chain fixture's tip: Thu 10 Dec 2026 12:00:00 UTC.
    nowMs: Number(slotToPosixMs(built.chain.tip, PREPROD_SLOT_CONFIG)),
    slotConfig: PREPROD_SLOT_CONFIG,
    title,
    titleUnit: unit,
    pledge: approved,
    feeSponsorAddress: addressHex(built.ctx.sponsor.address),
    resolved,
    allowedReferenceInputs: [contracts.title.referenceScript],
  };
}

describe("the signing policy on a Pledge built by the real builder", () => {
  beforeAll(warmUpBuilders, SET_UP_LIMIT_MS);

  it("accepts the builder's Pledge unchanged", async () => {
    const built = scene({ title: titleUtxo(active) });
    const tx = await buildPledge(built.ctx, { titleId: TITLE_ID, pledge });
    const verdict = checkPledgeTx(tx.unsignedTx, expectation(built, tx.unsignedTx));
    expect(verdict).toEqual({ ok: true, txHash: tx.txHash, ttlSlot: tx.validity.toSlot });
  });

  it("reads from Mesh's bytes what the builder says it built", async () => {
    const built = scene({ title: titleUtxo(active) });
    const tx = await buildPledge(built.ctx, { titleId: TITLE_ID, pledge });
    const decoded = decodeTx(tx.unsignedTx);
    expect(decoded.txHash).toBe(tx.txHash);
    expect(decoded.ttl).toBe(tx.validity.toSlot);
    expect([...decoded.requiredSigners].sort()).toEqual([HOLDER, LENDER].sort());
    expect(decoded.referenceInputs).toEqual([contracts.title.referenceScript]);
    expect(decoded.mint.size).toBe(0);
    // One redeemer, a spend, on the title input as the ledger orders inputs.
    expect(decoded.redeemers).toHaveLength(1);
    expect(decoded.redeemers[0]?.tag).toBe(0);
    const titleIndex = decoded.inputs.findIndex(
      (input) => input.txHash === tx.titleInput?.txHash && input.outputIndex === tx.titleInput.outputIndex,
    );
    expect(decoded.redeemers[0]?.index).toBe(titleIndex);
  });

  it("accepts it wherever the title input sorts among the fee sponsor's inputs", async () => {
    // The fixture's fee outputs are f0…01#0 and f0…02#0. Put the title after them, between them, and before them.
    const refs = [
      { txHash: `ff${"00".repeat(31)}`, outputIndex: 0 },
      { txHash: `${"f0".repeat(31)}01`, outputIndex: 1 },
      { txHash: `00${"11".repeat(31)}`, outputIndex: 0 },
    ];
    const places: number[] = [];
    for (const ref of refs) {
      const built = scene({ title: titleUtxo(active, { ref }) });
      const tx = await buildPledge(built.ctx, { titleId: TITLE_ID, pledge });
      const verdict = checkPledgeTx(tx.unsignedTx, expectation(built, tx.unsignedTx));
      expect(
        verdict.ok,
        `title input ${ref.txHash.slice(0, 8)}#${ref.outputIndex}: ${JSON.stringify(verdict)}`,
      ).toBe(true);
      places.push(decodeTx(tx.unsignedTx).redeemers[0]?.index ?? -1);
    }
    // The redeemer's index moved with the title input: the test did put it in different places.
    expect(new Set(places).size).toBeGreaterThan(1);
  });

  it("refuses the builder's Pledge for any other pledge than the one the bank approved, naming what differs", async () => {
    const built = scene({ title: titleUtxo(active) });
    const codes = async (offered: Pledge) => {
      const tx = await buildPledge(built.ctx, { titleId: TITLE_ID, pledge: offered });
      const verdict = checkPledgeTx(tx.unsignedTx, expectation(built, tx.unsignedTx));
      return verdict.ok ? [] : verdict.reasons.map((reason) => reason.code).sort();
    };
    expect(await codes({ ...pledge, lender: `1d${"00".repeat(26)}05` })).toEqual(
      ["datum_bytes_differ", "wrong_lender", "wrong_redeemer", "wrong_required_signers"].sort(),
    );
    expect(await codes({ ...pledge, claimCommitment: "c2".repeat(32) })).toEqual(
      ["datum_bytes_differ", "wrong_claim_commitment", "wrong_redeemer"].sort(),
    );
    expect(await codes({ ...pledge, reportHash: "4f".repeat(32) })).toEqual(
      ["datum_bytes_differ", "wrong_redeemer", "wrong_report_hash"].sort(),
    );
    expect(await codes({ ...pledge, enforceableAfter: pledge.enforceableAfter + BigInt(WEEK) })).toEqual(
      ["datum_bytes_differ", "wrong_enforceable_after", "wrong_redeemer"].sort(),
    );
  });

  it("refuses another builder's transaction on the same title: a Transfer is not a Pledge", async () => {
    const built = scene({ title: titleUtxo(active) });
    const tx = await buildTransfer(built.ctx, { titleId: TITLE_ID, newHolder: LENDER });
    const verdict = checkPledgeTx(tx.unsignedTx, expectation(built, tx.unsignedTx));
    expect(verdict.ok).toBe(false);
    const codes = verdict.ok ? [] : verdict.reasons.map((reason) => reason.code);
    expect(codes).toEqual(
      expect.arrayContaining([
        "wrong_status",
        "changed_immutable_fields",
        "wrong_redeemer",
        "wrong_required_signers",
        "validity_too_long",
      ]),
    );
  });
});
