import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { MeshTxBuilder, MeshWallet, type IListener, type UTxO } from "@meshsdk/core";
import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  buildBuy,
  buildIssue,
  buildList,
  buildPledge,
  buildTransfer,
  constr,
  createChainProvider,
  deployedContracts,
  findRegistryUtxo,
  findTitleUtxo,
  loadVerifiedDeployment,
  PREPROD_SLOT_CONFIG,
  ScriptEvaluationError,
  slotConfigFromGenesis,
  type BuildContext,
  type BuiltTx,
  type FullChainProvider,
  type SignerRole,
} from "../src/index.js";

/*
 * Issue -> Transfer -> Pledge -> (a Transfer the validator refuses) -> List -> Buy, with real
 * transactions on the devnet or on Preprod. Opt-in only:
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
    return {
      network,
      deployment: contracts,
      provider,
      slotConfig,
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
  async function signAndSubmit(built: BuiltTx, signers: Partial<Record<SignerRole, Party>>): Promise<void> {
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

  it("opens the test keys", async () => {
    for (const role of ["fee-sponsor", "carrier", "deployer", "admin-1", "admin-2", "bank-c-member"])
      parties[role] = await party(role, provider);
  });

  it("Issue: the carrier issues a title to the exporter", STEP, async () => {
    const built = await buildIssue(await context(), {
      carrier: who("carrier").keyHash,
      holder: who("deployer").keyHash,
      blCommitment: "b1".repeat(32),
      docCommitment: "d0".repeat(32),
    });
    await signAndSubmit(built, { carrier: who("carrier"), feeSponsor: who("fee-sponsor") });
    titleId = built.titleId;
    expect((await findTitleUtxo({ provider, deployment: contracts }, titleId)).datum).toEqual(
      built.expectedTitleDatum,
    );
  });

  it("Transfer: the exporter transfers it to the importer, who transfers it back", STEP, async () => {
    const there = await buildTransfer(await context(), { titleId, newHolder: who("admin-2").keyHash });
    await signAndSubmit(there, { holder: who("deployer"), feeSponsor: who("fee-sponsor") });
    const back = await buildTransfer(await context(), { titleId, newHolder: who("deployer").keyHash });
    await signAndSubmit(back, { holder: who("admin-2"), feeSponsor: who("fee-sponsor") });
  });

  it("Pledge: the exporter pledges it to the lender's key", STEP, async () => {
    const built = await buildPledge(await context(), {
      titleId,
      pledge: {
        lender: who("admin-1").keyHash,
        claimCommitment: "c1".repeat(32),
        reportHash: "4e".repeat(32),
        enforceableAfter: BigInt(Date.now()) + 7n * 86_400_000n,
      },
    });
    expect(built.validity.toSlot - built.validity.fromSlot).toBe(
      600_000 / (await context()).slotConfig.slotLength,
    );
    await signAndSubmit(built, {
      holder: who("deployer"),
      lender: who("admin-1"),
      feeSponsor: who("fee-sponsor"),
    });
  });

  it("pledged_transfer_rejected_by_evaluation", STEP, async () => {
    await expect(
      buildTransfer(
        await context(),
        { titleId, newHolder: who("admin-2").keyHash },
        { skipStateChecks: true },
      ),
    ).rejects.toThrow(ScriptEvaluationError);
  });

  it("List: the exporter and the lender offer it to the importer for tUSD-D", STEP, async () => {
    const ctx = await context();
    const built = await buildList(ctx, {
      titleId,
      terms: {
        buyer: who("admin-2").keyHash,
        expiresAt: BigInt(Date.now()) + 6n * 3_600_000n,
        settlement: { kind: "AtomicSwap", price: 500n, lenderAmount: 300n },
      },
    });
    await signAndSubmit(built, {
      holder: who("deployer"),
      lender: who("admin-1"),
      feeSponsor: who("fee-sponsor"),
    });
  });

  it("the member bank mints the tUSD-D the importer pays with", STEP, async () => {
    const bank = who("bank-c-member");
    const importer = who("admin-2");
    const registry = await findRegistryUtxo({ provider, deployment: contracts });
    const depositScript = z
      .object({ txHash: z.string(), outputIndex: z.number() })
      .parse(deployment.deposit?.referenceScript);
    const { collateral, utxos } = await funds(provider, bank.address);
    const unsigned = await new MeshTxBuilder({ fetcher: provider, evaluator: provider })
      .mintPlutusScriptV3()
      .mint("500", contracts.deposit.policyId, contracts.deposit.assetName)
      .mintTxInReference(depositScript.txHash, depositScript.outputIndex)
      .mintRedeemerValue(constr(0), "JSON")
      .readOnlyTxInReference(registry.ref.txHash, registry.ref.outputIndex)
      .txOut(importer.address, [
        { unit: "lovelace", quantity: "2000000" },
        { unit: `${contracts.deposit.policyId}${contracts.deposit.assetName}`, quantity: "500" },
      ])
      .requiredSignerHash(bank.keyHash)
      .txInCollateral(
        collateral.input.txHash,
        collateral.input.outputIndex,
        collateral.output.amount,
        collateral.output.address,
      )
      .changeAddress(bank.address)
      .selectUtxosFrom(utxos)
      .complete();
    const txHash = await provider.submitTx(await bank.wallet.signTx(unsigned, true));
    say(`mint tUSD-D: ${txHash}`);
    await confirmed(provider, txHash);
  });

  it("Buy: the importer pays and becomes the holder, with no part for the fee sponsor", STEP, async () => {
    const importer = who("admin-2");
    const built = await buildBuy(await context(), {
      titleId,
      payer: { address: importer.address, ...(await funds(provider, importer.address)) },
    });
    expect(built.requiredSigners).toEqual([{ keyHash: importer.keyHash, role: "buyer" }]);
    await signAndSubmit(built, { buyer: importer });
    const title = await findTitleUtxo({ provider, deployment: contracts }, titleId);
    expect(title.datum.holder).toBe(importer.keyHash);
    expect(title.datum.status).toEqual({ kind: "Active" });
  });
});
