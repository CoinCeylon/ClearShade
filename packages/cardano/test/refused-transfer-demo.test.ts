import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { ProviderError, type IEvaluator } from "@meshsdk/core";
import { beforeAll, describe, expect, it } from "vitest";

import * as main from "../src/index.js";
import {
  DemoModeError,
  encodeTitleAction,
  encodeTitleDatum,
  InvalidStateError,
  readKeyWitnesses,
  readTransaction,
  toCbor,
  type BuildContext,
  type TitleDatum,
} from "../src/index.js";
import {
  RefusedTransferDemoError,
  runRefusedTransferDemo,
  type DemoSigner,
  type RefusedTransferDemoParties,
} from "../src/builders/refused-transfer-demo.js";
import {
  contracts,
  scene,
  SET_UP_LIMIT_MS,
  TIP,
  TITLE_ID,
  TITLE_REF,
  titleUtxo,
  warmUpBuilders,
} from "./chain-fixture.js";
import { importer, lender, pledge, titleActive, titleListedSwapPledged, titlePledged } from "./fixtures.js";
import { TEST_HOLDER, TEST_SPONSOR, testKey, withWitnesses } from "./test-keys.js";

/*
 * The demo of a refused transfer. Nothing is sent anywhere: the "node" is a fake submitter that
 * answers as a node does when a script refuses a transaction. The holder and the fee sponsor are
 * the two labelled test keys of test-keys.ts, so the witnesses are real signatures.
 */

beforeAll(warmUpBuilders, SET_UP_LIMIT_MS);

/** The demo's title: pledged, and held by the test holder key. */
const pledgedTitle: TitleDatum = { ...titlePledged, holder: TEST_HOLDER.keyHash };

/** What a node says when a script refuses a transaction, as a provider reports it. */
const NODE_REFUSAL =
  'transaction submit error ShelleyTxValidationError ... (UtxowFailure (PlutusFailure "The script failed" ...))';
const refusing = (
  error: unknown = new ProviderError("rejected", { kind: "rejected", status: 400, body: NODE_REFUSAL }),
) => {
  const sent: string[] = [];
  return {
    sent,
    submitTx: (tx: string): Promise<string> => {
      sent.push(tx);
      return Promise.reject(error instanceof Error ? error : (error as Error));
    },
  };
};

function demo(options: { title?: TitleDatum; demoMode?: boolean | undefined; evaluator?: IEvaluator } = {}) {
  const made = scene({
    title: titleUtxo(options.title ?? pledgedTitle),
    sponsorKeyHash: TEST_SPONSOR.keyHash,
    ...("demoMode" in options
      ? options.demoMode === undefined
        ? {}
        : { demoMode: options.demoMode }
      : { demoMode: true }),
    ...(options.evaluator ? { evaluator: options.evaluator } : {}),
  });
  const holder = testKey(0x01);
  const sponsor = testKey(0x02);
  const submitter = refusing();
  const parties: RefusedTransferDemoParties = { signers: [sponsor, holder], submitter };
  return { ...made, holder, sponsor, submitter, parties };
}

const request = { titleId: TITLE_ID, newHolder: importer };

describe("the demo of a refused transfer", () => {
  it("builds the transfer of a pledged title without evaluating it, has it signed, sends it and returns the node's words", async () => {
    let evaluated = 0;
    const evaluator: IEvaluator = {
      evaluateTx: () => {
        evaluated += 1;
        return Promise.resolve([]);
      },
    };
    const { ctx, holder, sponsor, submitter, parties, sponsorUtxos, sponsorCollateral } = demo({ evaluator });
    const result = await runRefusedTransferDemo(ctx, request, parties);

    expect(result.rejected).toBe(true);
    if (!result.rejected) throw new Error("the fake node took the transaction");
    expect(result.nodeError).toBe(NODE_REFUSAL);
    expect(submitter.sent).toHaveLength(1);
    const [sent] = submitter.sent;
    if (!sent) throw new Error("nothing was sent");
    const view = readTransaction(sent);
    expect(result.txHash).toBe(view.txHash);

    // No script was evaluated: neither by the context's evaluator nor by Mesh, which would have
    // refused this very transaction (a transfer cannot clear a pledge).
    expect(evaluated).toBe(0);
    // The units are the most one transaction may use.
    expect(view.redeemers).toHaveLength(1);
    expect(view.redeemers[0]).toMatchObject({
      tag: "spend",
      data: toCbor(encodeTitleAction({ kind: "Transfer", newHolder: importer })),
      exUnits: { mem: 16_500_000, steps: 10_000_000_000 },
    });
    // The transaction is a Transfer that would leave the title Active with the new holder.
    const wouldBe: TitleDatum = { ...pledgedTitle, holder: importer, status: { kind: "Active" } };
    expect(view.outputs[0]).toMatchObject({
      address: contracts.title.address,
      lovelace: 3_000_000n,
      inlineDatum: toCbor(encodeTitleDatum(wouldBe)),
      hasReferenceScript: false,
    });
    expect(view.inputs).toContainEqual(TITLE_REF);
    for (const input of view.inputs.filter((ref) => ref.txHash !== TITLE_REF.txHash))
      expect(sponsorUtxos.map((utxo) => utxo.input)).toContainEqual({
        txHash: input.txHash,
        outputIndex: input.outputIndex,
      });
    expect(view.collateral).toEqual([sponsorCollateral.input]);
    expect(view.requiredSigners).toEqual([TEST_HOLDER.keyHash]);
    expect(view.validFromSlot).toBe(TIP);
    expect(view.validToSlot).toBe(TIP + 1800);
    // Never marked invalid: a node that refuses it takes no collateral.
    expect(view.isValid).toBe(true);
    expect(view.totalCollateral).not.toBeNull();

    // It carries every witness: the holder's and the fee sponsor's, and no other.
    const witnesses = readKeyWitnesses(sent);
    expect(witnesses.map((witness) => witness.publicKey).sort()).toEqual(
      [holder.publicKey, sponsor.publicKey].sort(),
    );
    expect(holder.signed()).toBe(1);
    expect(sponsor.signed()).toBe(1);
  });

  it("has the holder sign first and the fee sponsor last, and never calls a signer it does not need", async () => {
    const { ctx, parties, holder, sponsor } = demo();
    const order: string[] = [];
    const watch = (name: string, signer: DemoSigner): DemoSigner => ({
      keyHash: signer.keyHash,
      sign: (tx) => {
        order.push(name);
        return signer.sign(tx);
      },
    });
    const other = testKey(0x03);
    const lenderKey: DemoSigner = {
      keyHash: lender,
      sign: () => Promise.reject(new Error("the lender's key was asked to sign")),
    };
    await runRefusedTransferDemo(ctx, request, {
      ...parties,
      signers: [watch("other", other), lenderKey, watch("sponsor", sponsor), watch("holder", holder)],
    });
    expect(order).toEqual(["holder", "sponsor"]);
    expect(other.signed()).toBe(0);
  });

  it.each<[string, unknown, string]>([
    [
      "a provider's rejection with the node's text as its body",
      new ProviderError("rejected", { kind: "rejected", status: 400, body: NODE_REFUSAL }),
      NODE_REFUSAL,
    ],
    [
      "a provider's rejection with only a message",
      new ProviderError("the node said no", { kind: "rejected" }),
      "the node said no",
    ],
    [
      "a provider error of another kind with status 400",
      new ProviderError("bad request: script failed", { kind: "invalidRequest", status: 400 }),
      "bad request: script failed",
    ],
    [
      "a bare response with status 400",
      { status: 400, data: { message: NODE_REFUSAL } },
      JSON.stringify({ message: NODE_REFUSAL }),
    ],
    [
      "an error that wraps a response with status 400",
      { response: { status: 400, data: NODE_REFUSAL } },
      NODE_REFUSAL,
    ],
    ["the JSON text some providers throw", JSON.stringify({ status: 400, data: NODE_REFUSAL }), NODE_REFUSAL],
  ])("takes %s as the node's refusal", async (_, error, text) => {
    const { ctx, parties } = demo();
    const result = await runRefusedTransferDemo(ctx, request, { ...parties, submitter: refusing(error) });
    expect(result).toMatchObject({ rejected: true, nodeError: text });
  });

  it.each<[string, unknown]>([
    ["the provider being down", new ProviderError("status 503", { kind: "unavailable", status: 503 })],
    ["too many requests", new ProviderError("status 429", { kind: "rateLimited", status: 429 })],
    ["a wrong key", new ProviderError("forbidden", { kind: "unauthorized", status: 403 })],
    ["a bare response with status 500", { status: 500, data: "boom" }],
    ["text that is not JSON", "socket hang up"],
    ["a fault in a program", new TypeError("x is not a function")],
  ])("does not take %s for the node's refusal", async (_, error) => {
    const { ctx, parties } = demo();
    await expect(
      runRefusedTransferDemo(ctx, request, { ...parties, submitter: refusing(error) }),
    ).rejects.toBe(error);
  });

  it("says so when the node takes the transaction, which must never happen", async () => {
    const { ctx, parties } = demo();
    const result = await runRefusedTransferDemo(ctx, request, {
      ...parties,
      submitter: { submitTx: () => Promise.resolve("ab".repeat(32)) },
    });
    expect(result).toEqual({ rejected: false, txHash: "ab".repeat(32) });
  });

  describe("it cannot be reached by accident", () => {
    it("is refused unless the service runs with DEMO_MODE=true: nothing is read, signed or sent", async () => {
      for (const demoMode of [undefined, false, "true" as unknown as boolean]) {
        const { ctx, chain, parties, holder, sponsor, submitter } = demo({ demoMode });
        await expect(runRefusedTransferDemo(ctx, request, parties)).rejects.toThrow(DemoModeError);
        expect(chain.calls).toEqual([]);
        expect(holder.signed() + sponsor.signed()).toBe(0);
        expect(submitter.sent).toEqual([]);
      }
    });

    it.each<[string, (ctx: BuildContext) => BuildContext]>([
      ["mainnet", (ctx) => ({ ...ctx, network: "mainnet" as "preprod" })],
      ["preview", (ctx) => ({ ...ctx, network: "preview" as "preprod" })],
      ["a context for one network and contracts of another", (ctx) => ({ ...ctx, network: "devnet" })],
      [
        "a context and contracts that both say mainnet",
        (ctx) => ({
          ...ctx,
          network: "mainnet" as "preprod",
          deployment: { ...ctx.deployment, network: "mainnet" as "preprod" },
        }),
      ],
      [
        "a context and contracts that both say preview",
        (ctx) => ({
          ...ctx,
          network: "preview" as "preprod",
          deployment: { ...ctx.deployment, network: "preview" as "preprod" },
        }),
      ],
      [
        "contracts with a mainnet network id",
        (ctx) => ({ ...ctx, deployment: { ...ctx.deployment, networkId: 1 as 0 } }),
      ],
    ])("refuses %s: nothing is read, signed or sent", async (_, alter) => {
      const { ctx, chain, parties, holder, sponsor, submitter } = demo();
      await expect(runRefusedTransferDemo(alter(ctx), request, parties)).rejects.toThrow(
        /the demo runs on Preprod and on the devnet only/,
      );
      expect(chain.calls).toEqual([]);
      expect(holder.signed() + sponsor.signed()).toBe(0);
      expect(submitter.sent).toEqual([]);
    });

    it("runs on the devnet", async () => {
      const { ctx, parties } = demo();
      const devnet: BuildContext = {
        ...ctx,
        network: "devnet",
        deployment: { ...ctx.deployment, network: "devnet" },
      };
      await expect(runRefusedTransferDemo(devnet, request, parties)).resolves.toMatchObject({
        rejected: true,
      });
    });

    it.each<[string, TitleDatum, RegExp]>([
      // On an Active title this would be a real transfer, and the node would accept it.
      [
        "an Active title",
        { ...titleActive, holder: TEST_HOLDER.keyHash },
        /the title is Active: the demo is only for a Pledged title/,
      ],
      [
        "a listed title",
        { ...titleListedSwapPledged, holder: TEST_HOLDER.keyHash },
        /the title is Listed: the demo is only for a Pledged title/,
      ],
    ])("refuses %s: nothing is signed or sent", async (_, title, message) => {
      const { ctx, parties, holder, sponsor, submitter } = demo({ title });
      await expect(runRefusedTransferDemo(ctx, request, parties)).rejects.toThrow(InvalidStateError);
      await expect(runRefusedTransferDemo(ctx, request, parties)).rejects.toThrow(message);
      expect(holder.signed() + sponsor.signed()).toBe(0);
      expect(submitter.sent).toEqual([]);
    });

    it("refuses a new holder that is not 28 bytes, or is the holder", async () => {
      const { ctx, parties } = demo();
      await expect(
        runRefusedTransferDemo(ctx, { titleId: TITLE_ID, newHolder: "1e".repeat(27) }, parties),
      ).rejects.toThrow(/the new holder must be 28 bytes/);
      await expect(
        runRefusedTransferDemo(ctx, { titleId: TITLE_ID, newHolder: TEST_HOLDER.keyHash }, parties),
      ).rejects.toThrow(/the new holder already holds the title/);
    });

    it("refuses when the protocol parameters give no limit to set the units to", async () => {
      for (const maxTxExMem of ["0", "not a number", "-5"]) {
        const { ctx, chain, parties, holder, sponsor, submitter } = demo();
        chain.parameters = { ...chain.parameters, maxTxExMem };
        await expect(runRefusedTransferDemo(ctx, request, parties)).rejects.toThrow(
          /the protocol parameters give no execution-unit limit/,
        );
        expect(holder.signed() + sponsor.signed()).toBe(0);
        expect(submitter.sent).toEqual([]);
      }
    });

    it("is not exported from the package's main entry, only from its own", () => {
      expect(Object.keys(main)).not.toContain("runRefusedTransferDemo");
      expect(Object.keys(main).filter((name) => /refused/i.test(name))).toEqual([]);
      const manifest = JSON.parse(
        readFileSync(fileURLToPath(new URL("../package.json", import.meta.url)), "utf8"),
      ) as { exports: Record<string, { import: string }> };
      expect(manifest.exports["./refused-transfer-demo"]?.import).toBe(
        "./dist/builders/refused-transfer-demo.js",
      );
    });
  });

  describe("it sends nothing that is not fully and rightly signed", () => {
    const expectNothingSent = async (
      parties: RefusedTransferDemoParties,
      ctx: BuildContext,
      message: RegExp,
    ) => {
      await expect(runRefusedTransferDemo(ctx, request, parties)).rejects.toThrow(RefusedTransferDemoError);
      await expect(runRefusedTransferDemo(ctx, request, parties)).rejects.toThrow(message);
    };

    it("when no signer was passed for the holder, or for the fee sponsor: nothing is signed at all", async () => {
      const { ctx, parties, holder, sponsor, submitter } = demo();
      await expectNothingSent({ ...parties, signers: [sponsor] }, ctx, /no signer was passed for the holder/);
      await expectNothingSent(
        { ...parties, signers: [holder] },
        ctx,
        /no signer was passed for the feeSponsor/,
      );
      await expectNothingSent({ ...parties, signers: [] }, ctx, /no signer was passed for the holder/);
      expect(holder.signed() + sponsor.signed()).toBe(0);
      expect(submitter.sent).toEqual([]);
    });

    it("when a signer returns the transaction without its witness", async () => {
      const { ctx, parties, sponsor, submitter } = demo();
      const lazy: DemoSigner = { keyHash: TEST_HOLDER.keyHash, sign: (tx) => Promise.resolve(tx) };
      await expectNothingSent(
        { ...parties, signers: [lazy, sponsor] },
        ctx,
        /carries no valid witness of the holder/,
      );
      expect(submitter.sent).toEqual([]);
    });

    it("when a signer signs with another key than the one it stands for", async () => {
      const { ctx, parties, sponsor, submitter } = demo();
      const wrongKey = testKey(0x04);
      const impostor: DemoSigner = { keyHash: TEST_HOLDER.keyHash, sign: (tx) => wrongKey.sign(tx) };
      await expectNothingSent(
        { ...parties, signers: [impostor, sponsor] },
        ctx,
        /carries no valid witness of the holder/,
      );
      expect(submitter.sent).toEqual([]);
    });

    it("when a witness is not a signature of this transaction", async () => {
      const { ctx, parties, holder, sponsor, submitter } = demo();
      // The right public key, with 64 bytes that are not its signature.
      const forger: DemoSigner = {
        keyHash: TEST_HOLDER.keyHash,
        sign: (tx) => Promise.resolve(withWitnesses(tx, [[holder.publicKey, "00".repeat(64)]])),
      };
      await expectNothingSent(
        { ...parties, signers: [forger, sponsor] },
        ctx,
        /carries no valid witness of the holder/,
      );
      expect(submitter.sent).toEqual([]);
    });

    it("when a signer returns another transaction", async () => {
      const { ctx, parties, sponsor, submitter } = demo();
      const other = scene({ title: titleUtxo(titleActive) });
      const otherTx = (await main.buildTransfer(other.ctx, request)).unsignedTx;
      const swapper: DemoSigner = { keyHash: TEST_HOLDER.keyHash, sign: () => Promise.resolve(otherTx) };
      await expectNothingSent(
        { ...parties, signers: [swapper, sponsor] },
        ctx,
        /returned another transaction/,
      );
      const garbage: DemoSigner = {
        keyHash: TEST_HOLDER.keyHash,
        sign: () => Promise.resolve("not a transaction"),
      };
      await expectNothingSent(
        { ...parties, signers: [garbage, sponsor] },
        ctx,
        /returned another transaction/,
      );
      expect(submitter.sent).toEqual([]);
    });

    it("when a signer adds a witness the transaction does not need", async () => {
      const { ctx, parties, holder, sponsor, submitter } = demo();
      const extra = testKey(0x05);
      const generous: DemoSigner = {
        keyHash: TEST_HOLDER.keyHash,
        sign: async (tx) => extra.sign(await holder.sign(tx)),
      };
      await expectNothingSent(
        { ...parties, signers: [generous, sponsor] },
        ctx,
        /carries a witness it does not need/,
      );
      expect(submitter.sent).toEqual([]);
    });
  });

  it("uses the fixed test keys only: their hashes are those of the labelled seeds", () => {
    expect(TEST_HOLDER.keyHash).toBe("0d6a577e9441ad8ed9663931906e4d43ece8f82c712b1d0235affb06");
    expect(TEST_HOLDER.keyHash).not.toBe(TEST_SPONSOR.keyHash);
    expect(pledge.lender).not.toBe(TEST_HOLDER.keyHash);
  });
});
