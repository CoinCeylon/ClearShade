import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { MeshWallet, type IListener, type UTxO } from "@meshsdk/core";
import { describe, expect, it } from "vitest";
import { z } from "zod";

import { runRefusedTransferDemo } from "../src/builders/refused-transfer-demo.js";
import {
  buildBuy,
  buildCancelListing,
  buildConfirmRelease,
  buildDepositBurn,
  buildDepositMint,
  buildEnforce,
  buildIssue,
  buildList,
  buildPledge,
  buildReleasePledge,
  buildSurrender,
  buildTransfer,
  ChainStateError,
  createChainProvider,
  deployedContracts,
  findTitleUtxo,
  ListingNotExpiredError,
  loadVerifiedDeployment,
  PREPROD_SLOT_CONFIG,
  ScriptEvaluationError,
  slotConfigFromGenesis,
  slotToPosixMs,
  type BuildContext,
  type BuiltDepositTx,
  type BuiltTx,
  type FullChainProvider,
  type SignerRole,
} from "../src/index.js";

/*
 * The whole life of a title with real transactions, on the devnet or on Preprod:
 *
 *   first title:   Issue -> Transfer there and back -> Pledge -> a Transfer the validator refuses,
 *                  then the same Transfer sent so that the node refuses it -> List -> cancel by the
 *                  lender -> List -> tUSD-D mint -> Buy -> burn in place -> Surrender
 *   second title:  Issue -> Pledge -> ReleasePledge -> Pledge (already enforceable) -> Enforce ->
 *                  List (bank-confirmed) -> cancel by the holder -> List (short) -> cancel by
 *                  expiry -> List -> ConfirmRelease
 *
 * Opt-in only:
 *
 *   pnpm --filter @clearshade/cardano test:devnet     (Yaci DevKit running, deployed with
 *                                                      `pnpm deploy:cardano --network devnet`)
 *   pnpm --filter @clearshade/cardano test:preprod    (prints an explorer link for each step)
 *
 * It needs what a session without a network cannot have: the title validator deployed on that
 * network and recorded in deployments/<network>.json (#26), the List and Buy rules in the
 * validator (#22), and funded test keys in .keys/<network>/ (git-ignored, never printed).
 *
 * The test keys stand in for the parties: `carrier` issues, `deployer` is the exporter,
 * `admin-1` is the lender's one-time key, `admin-2` is the importer, `bank-c-member` mints the
 * tUSD-D the importer pays with, and `fee-sponsor` pays for everything but the Buy.
 */

const network = z.enum(["devnet", "preprod"]).parse(process.env.CLEARSHADE_FLOW_NETWORK);

const KeyFile = z.object({
  mnemonic: z.string(),
  address: z.string().startsWith("addr_test1"),
  keyHash: z.string().regex(/^[0-9a-f]{56}$/),
});

type Party = { wallet: MeshWallet; address: string; keyHash: string };

async function party(role: string, provider: FullChainProvider): Promise<Party> {
  const path = fileURLToPath(new URL(`../../../.keys/${network}/${role}.json`, import.meta.url));
  const key = KeyFile.parse(JSON.parse(readFileSync(path, "utf8")));
  const wallet = new MeshWallet({
    networkId: 0,
    fetcher: provider,
    submitter: provider,
    key: { type: "mnemonic", words: key.mnemonic.split(" ") },
  });
  await wallet.init();
  return { wallet, address: key.address, keyHash: key.keyHash };
}

const isAdaOnly = (utxo: UTxO) =>
  utxo.output.amount.every((asset) => asset.unit === "lovelace") &&
  !utxo.output.plutusData &&
  !utxo.output.scriptRef;
const lovelace = (utxo: UTxO) =>
  BigInt(utxo.output.amount.find((asset) => asset.unit === "lovelace")?.quantity ?? "0");

/** One ADA-only output of at least 5 ADA as collateral, and the others to pay with. */
async function funds(provider: FullChainProvider, address: string) {
  const utxos = await provider.fetchAddressUTxOs(address);
  const collateral = utxos.find(
    (utxo) => isAdaOnly(utxo) && lovelace(utxo) >= 5_000_000n && lovelace(utxo) <= 20_000_000n,
  );
  if (!collateral)
    throw new Error(`${address} needs one ADA-only output of 5 to 20 ADA to put up as collateral`);
  return { collateral, utxos: utxos.filter((utxo) => utxo !== collateral) };
}

function confirmed(provider: FullChainProvider, txHash: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${txHash} was not confirmed in ten minutes`)), 600_000);
    (provider as unknown as IListener).onTxConfirmed(
      txHash,
      () => {
        clearTimeout(timer);
        resolve();
      },
      120,
    );
  });
}

const say = (line: string) => process.stdout.write(`${line}\n`);

// A transaction waits for a block, and Preprod makes one every 20 seconds on average.
const STEP = { timeout: 15 * 60_000 };

describe(`the title flow on ${network}`, () => {
  const provider = createChainProvider(network, {
    ...(process.env.KOIOS_API_TOKEN ? { koiosToken: process.env.KOIOS_API_TOKEN } : {}),
  });
  const { blueprint, deployment } = loadVerifiedDeployment(network);
  const contracts = deployedContracts(blueprint, deployment);
  const parties: Partial<Record<string, Party>> = {};
  const who = (role: string): Party => {
    const found = parties[role];
    if (!found) throw new Error(`the key of ${role} was not opened`);
    return found;
  };
  let titleId = "";

  let slotLength = 1000;

  async function context(): Promise<BuildContext> {
    const sponsor = who("fee-sponsor");
    const slotConfig =
      network === "preprod"
        ? PREPROD_SLOT_CONFIG
        : slotConfigFromGenesis(
            z
              .object({ system_start: z.number(), slot_length: z.number() })
              .transform((genesis) => ({
                systemStart: genesis.system_start,
                slotLength: genesis.slot_length,
              }))
              .parse(await provider.get("genesis")),
          );
    slotLength = slotConfig.slotLength;
    return {
      network,
      deployment: contracts,
      provider,
      slotConfig,
      // tUSD-D and the refused-transfer step are demo paths: this flow is the demo.
      demoMode: true,
      sponsor: {
        address: sponsor.address,
        keyHash: sponsor.keyHash,
        ...(await funds(provider, sponsor.address)),
      },
      // On the devnet the node evaluates; on Preprod Mesh runs the scripts on this machine.
      ...(network === "devnet" ? { evaluator: provider } : {}),
    };
  }

  /** Every required signer adds a witness, the fee sponsor last; then the transaction is submitted. */
  async function signAndSubmit(
    built: BuiltTx | BuiltDepositTx,
    signers: Partial<Record<SignerRole, Party>>,
  ): Promise<void> {
    let tx = built.unsignedTx;
    const order = [...built.requiredSigners].sort(
      (a, b) => Number(a.role === "feeSponsor") - Number(b.role === "feeSponsor"),
    );
    for (const { role, keyHash } of order) {
      const signer = signers[role];
      if (!signer || signer.keyHash !== keyHash)
        throw new Error(`no key for the ${role} of this transaction`);
      tx = await signer.wallet.signTx(tx, true);
    }
    const txHash = await provider.submitTx(tx);
    expect(txHash).toBe(built.txHash);
    say(
      network === "preprod"
        ? `${built.purpose}: https://preprod.cardanoscan.io/transaction/${txHash}`
        : `${built.purpose}: ${txHash}`,
    );
    await confirmed(provider, txHash);
  }

  /** The chain's own time, from its tip: what "now" means to a validator. */
  async function chainNow(): Promise<bigint> {
    const ctx = await context();
    return slotToPosixMs(await provider.tipSlot(), ctx.slotConfig);
  }

  const key = (role: string) => who(role).keyHash;
  const sponsored = { feeSponsor: () => who("fee-sponsor") };

  it("opens the test keys", async () => {
    for (const role of ["fee-sponsor", "carrier", "deployer", "admin-1", "admin-2", "bank-c-member"])
      parties[role] = await party(role, provider);
  });

  // --- The first title --------------------------------------------------------------------------

  it("Issue: the carrier issues a title to the exporter", STEP, async () => {
    const built = await buildIssue(await context(), {
      carrier: key("carrier"),
      holder: key("deployer"),
      blCommitment: "b1".repeat(32),
      docCommitment: "d0".repeat(32),
    });
    await signAndSubmit(built, { carrier: who("carrier"), feeSponsor: sponsored.feeSponsor() });
    titleId = built.titleId;
    expect((await findTitleUtxo({ provider, deployment: contracts }, titleId)).datum).toEqual(
      built.expectedTitleDatum,
    );
  });

  it("Transfer: the exporter transfers it to the importer, who transfers it back", STEP, async () => {
    const there = await buildTransfer(await context(), { titleId, newHolder: key("admin-2") });
    await signAndSubmit(there, { holder: who("deployer"), feeSponsor: sponsored.feeSponsor() });
    const back = await buildTransfer(await context(), { titleId, newHolder: key("deployer") });
    await signAndSubmit(back, { holder: who("admin-2"), feeSponsor: sponsored.feeSponsor() });
  });

  it(
    "Pledge: the exporter pledges it to the lender's key, for exactly ten minutes of validity",
    STEP,
    async () => {
      const built = await buildPledge(await context(), {
        titleId,
        pledge: {
          lender: key("admin-1"),
          claimCommitment: "c1".repeat(32),
          reportHash: "4e".repeat(32),
          enforceableAfter: (await chainNow()) + 7n * 86_400_000n,
        },
      });
      expect(built.validity.toSlot - built.validity.fromSlot).toBe(600_000 / slotLength);
      await signAndSubmit(built, {
        holder: who("deployer"),
        lender: who("admin-1"),
        feeSponsor: sponsored.feeSponsor(),
      });
    },
  );

  it("pledged_transfer_rejected_by_evaluation", STEP, async () => {
    await expect(
      buildTransfer(await context(), { titleId, newHolder: key("admin-2") }, { skipStateChecks: true }),
    ).rejects.toThrow(ScriptEvaluationError);
  });

  it(
    "the same transfer, sent without evaluation, is refused by the node; the title stays Pledged",
    STEP,
    async () => {
      const result = await runRefusedTransferDemo(
        await context(),
        { titleId, newHolder: key("admin-2") },
        {
          signers: [who("deployer"), who("fee-sponsor")].map(({ keyHash, wallet }) => ({
            keyHash,
            sign: (tx: string) => wallet.signTx(tx, true),
          })),
          submitter: provider,
        },
      );
      expect(result.rejected).toBe(true);
      if (result.rejected) say(`refused transfer: the node said: ${result.nodeError}`);
      expect((await findTitleUtxo({ provider, deployment: contracts }, titleId)).datum.status.kind).toBe(
        "Pledged",
      );
    },
  );

  const swapTerms = async () => ({
    buyer: key("admin-2"),
    expiresAt: (await chainNow()) + 6n * 3_600_000n,
    settlement: { kind: "AtomicSwap" as const, price: 500n, lenderAmount: 300n },
  });

  it("List, then CancelListing by the lender: the pledge is restored", STEP, async () => {
    const list = await buildList(await context(), { titleId, terms: await swapTerms() });
    await signAndSubmit(list, {
      holder: who("deployer"),
      lender: who("admin-1"),
      feeSponsor: sponsored.feeSponsor(),
    });
    const cancel = await buildCancelListing(await context(), { titleId, by: "lender" });
    await signAndSubmit(cancel, { lender: who("admin-1"), feeSponsor: sponsored.feeSponsor() });
    expect((await findTitleUtxo({ provider, deployment: contracts }, titleId)).datum.status.kind).toBe(
      "Pledged",
    );
  });

  it("List again: the exporter and the lender offer it to the importer for tUSD-D", STEP, async () => {
    const built = await buildList(await context(), { titleId, terms: await swapTerms() });
    await signAndSubmit(built, {
      holder: who("deployer"),
      lender: who("admin-1"),
      feeSponsor: sponsored.feeSponsor(),
    });
  });

  it("tUSD-D mint: the member bank mints what the importer pays with", STEP, async () => {
    const built = await buildDepositMint(await context(), {
      bank: key("bank-c-member"),
      recipient: who("admin-2").address,
      amount: 500n,
    });
    await signAndSubmit(built, { bank: who("bank-c-member"), feeSponsor: sponsored.feeSponsor() });
  });

  let lenderPayment = { txHash: "", outputIndex: 1 };

  it("Buy: the importer pays and becomes the holder, with no part for the fee sponsor", STEP, async () => {
    const importer = who("admin-2");
    const built = await buildBuy(await context(), {
      titleId,
      payer: { address: importer.address, ...(await funds(provider, importer.address)) },
    });
    expect(built.requiredSigners).toEqual([{ keyHash: importer.keyHash, role: "buyer" }]);
    await signAndSubmit(built, { buyer: importer });
    // The lender's share is the output after the title's.
    lenderPayment = { txHash: built.txHash, outputIndex: 1 };
    const title = await findTitleUtxo({ provider, deployment: contracts }, titleId);
    expect(title.datum.holder).toBe(importer.keyHash);
    expect(title.datum.status).toEqual({ kind: "Active" });
  });

  it("burn in place: the lender's tUSD-D is burned at its one-time address", STEP, async () => {
    const built = await buildDepositBurn(await context(), { utxo: lenderPayment });
    expect(built.amount).toBe(300n);
    await signAndSubmit(built, { lender: who("admin-1"), feeSponsor: sponsored.feeSponsor() });
  });

  it("Surrender: the holder and the carrier end the title, and its token is gone", STEP, async () => {
    const built = await buildSurrender(await context(), { titleId });
    await signAndSubmit(built, {
      holder: who("admin-2"),
      carrier: who("carrier"),
      feeSponsor: sponsored.feeSponsor(),
    });
    await expect(findTitleUtxo({ provider, deployment: contracts }, titleId)).rejects.toThrow(
      ChainStateError,
    );
  });

  // --- The second title -------------------------------------------------------------------------

  let second = "";
  const pledgeNow = async () => ({
    lender: key("admin-1"),
    claimCommitment: "c2".repeat(32),
    reportHash: "4f".repeat(32),
    // Already enforceable: an hour before the chain's own time.
    enforceableAfter: (await chainNow()) - 3_600_000n,
  });

  it(
    "Issue a second title, Pledge it, and ReleasePledge with the lender's signature alone",
    STEP,
    async () => {
      const issue = await buildIssue(await context(), {
        carrier: key("carrier"),
        holder: key("deployer"),
        blCommitment: "b2".repeat(32),
        docCommitment: "d1".repeat(32),
      });
      await signAndSubmit(issue, { carrier: who("carrier"), feeSponsor: sponsored.feeSponsor() });
      second = issue.titleId;
      const pledged = await buildPledge(await context(), { titleId: second, pledge: await pledgeNow() });
      await signAndSubmit(pledged, {
        holder: who("deployer"),
        lender: who("admin-1"),
        feeSponsor: sponsored.feeSponsor(),
      });
      const release = await buildReleasePledge(await context(), { titleId: second });
      expect(release.requiredSigners.map((signer) => signer.role)).toEqual(["lender", "feeSponsor"]);
      await signAndSubmit(release, { lender: who("admin-1"), feeSponsor: sponsored.feeSponsor() });
      const title = await findTitleUtxo({ provider, deployment: contracts }, second);
      expect(title.datum.status).toEqual({ kind: "Active" });
      expect(title.datum.holder).toBe(key("deployer"));
    },
  );

  it("Pledge again, then Enforce: the lender alone moves the title to its own key", STEP, async () => {
    const pledged = await buildPledge(await context(), { titleId: second, pledge: await pledgeNow() });
    await signAndSubmit(pledged, {
      holder: who("deployer"),
      lender: who("admin-1"),
      feeSponsor: sponsored.feeSponsor(),
    });
    const enforce = await buildEnforce(await context(), { titleId: second, newHolder: key("admin-1") });
    expect(enforce.requiredSigners.map((signer) => signer.role)).toEqual(["lender", "feeSponsor"]);
    await signAndSubmit(enforce, { lender: who("admin-1"), feeSponsor: sponsored.feeSponsor() });
    expect((await findTitleUtxo({ provider, deployment: contracts }, second)).datum.holder).toBe(
      key("admin-1"),
    );
  });

  const bankTerms = async (validForMs: bigint) => ({
    buyer: key("admin-2"),
    expiresAt: (await chainNow()) + validForMs,
    settlement: {
      kind: "BankConfirmed" as const,
      buyerBank: key("bank-c-member"),
      termsHash: "74".repeat(32),
    },
  });

  it("List (bank-confirmed), then CancelListing by the holder", STEP, async () => {
    const list = await buildList(await context(), {
      titleId: second,
      terms: await bankTerms(6n * 3_600_000n),
    });
    await signAndSubmit(list, { holder: who("admin-1"), feeSponsor: sponsored.feeSponsor() });
    const cancel = await buildCancelListing(await context(), { titleId: second, by: "holder" });
    await signAndSubmit(cancel, { holder: who("admin-1"), feeSponsor: sponsored.feeSponsor() });
  });

  it(
    "List with a short expiry, then CancelListing by expiry: refused before, signed by nobody after",
    STEP,
    async () => {
      const terms = await bankTerms(4n * 60_000n);
      const list = await buildList(await context(), { titleId: second, terms });
      await signAndSubmit(list, { holder: who("admin-1"), feeSponsor: sponsored.feeSponsor() });
      await expect(buildCancelListing(await context(), { titleId: second, by: "expiry" })).rejects.toThrow(
        ListingNotExpiredError,
      );
      // Until the chain's own time has passed the expiry by a slot or two.
      while ((await chainNow()) <= terms.expiresAt + 2000n)
        await new Promise((resolve) => setTimeout(resolve, 5000));
      const cancel = await buildCancelListing(await context(), { titleId: second, by: "expiry" });
      expect(cancel.requiredSigners).toEqual([{ keyHash: key("fee-sponsor"), role: "feeSponsor" }]);
      await signAndSubmit(cancel, { feeSponsor: sponsored.feeSponsor() });
    },
  );

  it(
    "List, then ConfirmRelease: the buyer's bank and the holder sign, the buyer does not",
    STEP,
    async () => {
      const list = await buildList(await context(), {
        titleId: second,
        terms: await bankTerms(6n * 3_600_000n),
      });
      await signAndSubmit(list, { holder: who("admin-1"), feeSponsor: sponsored.feeSponsor() });
      const release = await buildConfirmRelease(await context(), {
        titleId: second,
        paymentRef: "9a".repeat(32),
      });
      expect(release.requiredSigners.map((signer) => signer.role)).toEqual(["bank", "holder", "feeSponsor"]);
      await signAndSubmit(release, {
        bank: who("bank-c-member"),
        holder: who("admin-1"),
        feeSponsor: sponsored.feeSponsor(),
      });
      const title = await findTitleUtxo({ provider, deployment: contracts }, second);
      expect(title.datum.holder).toBe(key("admin-2"));
      expect(title.datum.status).toEqual({ kind: "Active" });
    },
  );
});
