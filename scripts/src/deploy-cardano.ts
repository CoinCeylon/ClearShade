/*
 * pnpm deploy:cardano --network preprod|devnet [--only registry|deposit|title] [--carrier-key-hash <hash>]
 *
 * Deploys in the order of DESIGN §5.1 and records everything in deployments/<network>.json:
 *   1. registry: publish its reference script at the always_fail address, then the Bootstrap
 *      transaction that spends the seed, mints the auth NFT and writes the first registry datum;
 *   2. deposit: publish the tUSD-D policy, applied to the registry policy ID, as a reference script;
 *   3. title: publish the title validator, applied to the registry policy ID and the tUSD-D
 *      policy ID, as a reference script (#26).
 *
 * A run without --only deploys registry and deposit, and only reports on title. The title is
 * deployed on its own, with `--only title`: its policy ID is permanent, so it is a step a person
 * takes on purpose (docs/SETUP.md §11). Once a title is recorded, `--only title` refuses to run;
 * `--redeploy-and-strand-every-title` replaces it, and only when plutus.json gives another script.
 *
 * Running it again submits nothing: each recorded component is checked against plutus.json and
 * the chain, and reported as already deployed. A validator that changed since it was deployed
 * stops the run (the freeze rule, #26). The deployer pays for everything; nothing is printed that
 * is secret.
 */
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

import {
  constr,
  DEPOSIT_ASSET_NAME,
  encodeRegistryDatum,
  loadBlueprint,
  parseDeployment,
  REGISTRY_ASSET_NAME,
  scriptAddress,
  type AppliedScript,
  type Blueprint,
  type Deployment,
  type OutRef,
  type RegistryDatum,
} from "@clearshade/cardano";
import { MeshTxBuilder, YaciProvider, type UTxO } from "@meshsdk/core";

import { ada, chainFor, isPureAda, lovelaceOf, sameRef, txLink, waitForTx, type Chain } from "./lib/chain.js";
import { checkFrozen, depositScript, emptyDeployment, parseOnly, registryScript } from "./lib/deploy-plan.js";
import { cliOptions, loadEnv, parseNetwork, ROOT, run, writeFileAtomic, type Network } from "./lib/env.js";
import { ADMINS, openWallet, readKey } from "./lib/keys.js";
import {
  publishReferenceScript as publishScript,
  referenceScriptLive as scriptLive,
  type Publishing,
} from "./lib/reference-script.js";
import {
  assertTitleFrozen,
  deployTitle,
  redeployRequested,
  REDEPLOY_FLAG,
  reportTitle,
} from "./lib/title-deploy.js";

/** The demo carrier's code in the registry (DESIGN §5.2). */
const DEMO_CARRIER_CODE = "DEMO";
/** The seed must hold at least this much: it also serves as the Bootstrap collateral. */
const MIN_SEED = 10_000_000n;
/** ADA kept with the registry NFT and its datum; well above the minimum for that output. */
const REGISTRY_OUTPUT_LOVELACE = 5_000_000n;

type Wallet = Awaited<ReturnType<typeof openWallet>>;

type Context = {
  network: Network;
  chain: Chain;
  deployer: Wallet;
  file: string;
  deployment: Deployment;
  blueprint: Blueprint;
};

function save(context: Context): void {
  mkdirSync(dirname(context.file), { recursive: true });
  writeFileAtomic(context.file, `${JSON.stringify(parseDeployment(context.deployment), null, 2)}\n`);
}

/** The chain, the deployer and the lock address, as the reference-script steps take them. */
const publishing = (context: Context): Publishing => ({
  network: context.network,
  chain: context.chain,
  deployer: context.deployer,
  alwaysFailAddress: context.deployment.alwaysFail.address,
  log: (line) => console.log(line),
});

function newBuilder(chain: Chain): MeshTxBuilder {
  return new MeshTxBuilder({ fetcher: chain, submitter: chain, evaluator: chain });
}

async function signAndSubmit(context: Context, unsigned: string): Promise<string> {
  const signed = await context.deployer.wallet.signTx(unsigned, false);
  return context.chain.submitTx(signed);
}

/** Publishes a script as a reference script at the always_fail address. The seed, if given, is not spent. */
const publishReferenceScript = (context: Context, script: AppliedScript, keep?: OutRef): Promise<OutRef> =>
  publishScript(publishing(context), script, keep);

/** True when the reference-script output is still there (nothing can spend it, so it is there once confirmed). */
const referenceScriptLive = (context: Context, ref: OutRef): Promise<boolean> =>
  scriptLive(context.chain, context.deployment.alwaysFail.address, ref);

function initialRegistryDatum(network: Network, carrierKeyHash: string | undefined): RegistryDatum {
  return {
    version: 1,
    carriers: [{ keyHash: carrierKeyHash ?? readKey(network, "carrier").keyHash, code: DEMO_CARRIER_CODE }],
    banks: [readKey(network, "bank-c-member").keyHash],
    admins: ADMINS.map((role) => readKey(network, role).keyHash),
    threshold: 2,
  };
}

/** What the seed UTxO holds when the deploy has to make one. */
const SEED_LOVELACE = 20_000_000n;
/** What the deployer needs besides the seed, to pay for the reference script and the fees. */
const MIN_SPARE = 100_000_000n;

const byLovelace = (a: UTxO, b: UTxO) =>
  lovelaceOf(a) < lovelaceOf(b) ? -1 : lovelaceOf(a) > lovelaceOf(b) ? 1 : 0;

/**
 * The seed: the smallest pure-ADA deployer UTxO big enough to be the seed and the collateral,
 * leaving at least MIN_SPARE in the other UTxOs to pay for everything else. Null if there is none.
 */
function pickSeed(utxos: UTxO[]): UTxO | null {
  const total = utxos.reduce((sum, utxo) => sum + lovelaceOf(utxo), 0n);
  const candidates = utxos.filter((utxo) => isPureAda(utxo) && lovelaceOf(utxo) >= MIN_SEED).sort(byLovelace);
  return candidates.find((utxo) => total - lovelaceOf(utxo) >= MIN_SPARE) ?? null;
}

/**
 * Finds the seed, first splitting the deployer's funds when they sit in a single UTxO (as after
 * one faucet payment or one transfer): the seed must stay unspent while the reference script is
 * paid for from the rest.
 */
async function seedOrSplit(context: Context): Promise<UTxO> {
  const { network, chain, deployer } = context;
  const utxos = await deployer.wallet.getUtxos();
  const found = pickSeed(utxos);
  if (found) return found;

  const total = utxos.reduce((sum, utxo) => sum + lovelaceOf(utxo), 0n);
  if (total < SEED_LOVELACE + MIN_SPARE)
    throw new Error(
      `the deployer holds ${ada(total)} and needs at least ${ada(SEED_LOVELACE + MIN_SPARE)}; fund it first, ` +
        "or check that the chain can be read (Mesh reports a failed read as no UTxOs)",
    );
  const unsigned = await newBuilder(chain)
    .txOut(deployer.address, [{ unit: "lovelace", quantity: SEED_LOVELACE.toString() }])
    .changeAddress(deployer.address)
    .selectUtxosFrom(utxos)
    .complete();
  const txHash = await signAndSubmit(context, unsigned);
  console.log(`  split the deployer's funds to make a seed UTxO: ${txLink(network, txHash)}`);
  await waitForTx(chain, txHash);

  const seed = pickSeed(await deployer.wallet.getUtxos());
  if (!seed) throw new Error("the split is confirmed, but no seed UTxO is found yet; run the deploy again");
  return seed;
}

async function deployRegistry(context: Context, carrierKeyHash: string | undefined): Promise<void> {
  const { network, chain, deployer, deployment } = context;
  console.log("registry:");
  const datum = encodeRegistryDatum(initialRegistryDatum(network, carrierKeyHash));

  const seedUtxo = await seedOrSplit(context);
  const seed: OutRef = { txHash: seedUtxo.input.txHash, outputIndex: seedUtxo.input.outputIndex };
  const script = registryScript(context.blueprint, seed);
  const address = scriptAddress(script.code, 0);
  console.log(`  seed ${seed.txHash}#${seed.outputIndex}, policy ID ${script.hash}`);

  // 1. The reference script first, without spending the seed. If the run stops after this, the
  //    next run picks a seed again and publishes again: only the locked tADA is lost.
  const referenceScript = await publishReferenceScript(context, script, seed);

  // 2. Bootstrap: spend the seed, mint the NFT, write the registry datum.
  const others = (await deployer.wallet.getUtxos()).filter(
    (utxo) => !sameRef(utxo, seed.txHash, seed.outputIndex),
  );
  const unsigned = await newBuilder(chain)
    .txIn(seedUtxo.input.txHash, seedUtxo.input.outputIndex, seedUtxo.output.amount, seedUtxo.output.address)
    .mintPlutusScriptV3()
    .mint("1", script.hash, REGISTRY_ASSET_NAME)
    .mintingScript(script.code)
    .mintRedeemerValue(constr(0), "JSON")
    .txOut(address, [
      { unit: "lovelace", quantity: REGISTRY_OUTPUT_LOVELACE.toString() },
      { unit: `${script.hash}${REGISTRY_ASSET_NAME}`, quantity: "1" },
    ])
    .txOutInlineDatumValue(datum, "JSON")
    .txInCollateral(
      seedUtxo.input.txHash,
      seedUtxo.input.outputIndex,
      seedUtxo.output.amount,
      seedUtxo.output.address,
    )
    .changeAddress(deployer.address)
    .selectUtxosFrom(others)
    .complete();
  const bootstrapTx = await signAndSubmit(context, unsigned);

  // Recorded as soon as it is submitted: the seed is spent now, so a second Bootstrap is impossible
  // and a rerun must find this one rather than start another registry.
  deployment.registry = {
    seed,
    scriptHash: script.hash,
    policyId: script.hash,
    address,
    assetName: REGISTRY_ASSET_NAME,
    blueprintHash: script.blueprintHash,
    bootstrapTx,
    referenceScript,
  };
  save(context);
  console.log(`  Bootstrap submitted: ${txLink(network, bootstrapTx)}`);
  await waitForTx(chain, bootstrapTx);
  console.log("  confirmed: the registry NFT and datum are live");
}

async function checkRegistry(context: Context): Promise<void> {
  const registry = context.deployment.registry;
  if (!registry) return;
  const holders = await context.chain.fetchAddressUTxOs(
    registry.address,
    `${registry.policyId}${registry.assetName}`,
  );
  if (holders.length !== 1)
    throw new Error(
      `registry: the Bootstrap is recorded, but ${holders.length} UTxOs hold its NFT at ${registry.address}. ` +
        `If the transaction was submitted moments ago, or the chain could not be read, wait and run again: ${txLink(context.network, registry.bootstrapTx)}`,
    );
  if (!(await referenceScriptLive(context, registry.referenceScript)))
    throw new Error(
      "registry: its reference-script output is not on the chain, or the chain could not be read",
    );
  console.log(`registry: already deployed. Bootstrap ${txLink(context.network, registry.bootstrapTx)}`);
  console.log(`          reference script ${txLink(context.network, registry.referenceScript.txHash)}`);
}

async function deployDeposit(context: Context): Promise<void> {
  const registry = context.deployment.registry;
  if (!registry) throw new Error("deposit needs the registry: deploy it first");
  console.log("deposit:");
  const script = depositScript(context.blueprint, registry.policyId);
  console.log(`  tUSD-D policy ID ${script.hash}`);
  const referenceScript = await publishReferenceScript(context, script);
  context.deployment.deposit = {
    params: [registry.policyId],
    scriptHash: script.hash,
    policyId: script.hash,
    assetName: DEPOSIT_ASSET_NAME,
    blueprintHash: script.blueprintHash,
    referenceScript,
  };
  save(context);
}

async function checkDeposit(context: Context): Promise<void> {
  const deposit = context.deployment.deposit;
  if (!deposit) return;
  if (!(await referenceScriptLive(context, deposit.referenceScript)))
    throw new Error(
      "deposit: its reference-script output is not on the chain, or the chain could not be read",
    );
  console.log(
    `deposit:  already deployed. Reference script ${txLink(context.network, deposit.referenceScript.txHash)}`,
  );
}

/** On the devnet the deployer is topped up from the local faucet. */
async function topUpDevnet(context: Context): Promise<void> {
  if (!(context.chain instanceof YaciProvider)) return;
  const utxos = await context.deployer.wallet.getUtxos();
  if (utxos.some((utxo) => isPureAda(utxo) && lovelaceOf(utxo) >= MIN_SEED)) return;
  await context.chain.addressTopup(context.deployer.address, "10000");
  console.log("devnet: the deployer was topped up with 10,000 ADA");
}

run(async () => {
  loadEnv();
  const options = cliOptions({
    network: { type: "string" },
    only: { type: "string" },
    "carrier-key-hash": { type: "string" },
    [REDEPLOY_FLAG]: { type: "boolean" },
  });
  const network = parseNetwork(options.network);
  const only = parseOnly(options.only);
  const redeployTitle = redeployRequested(only, options[REDEPLOY_FLAG]);
  const carrierKeyHash = options["carrier-key-hash"];
  if (carrierKeyHash !== undefined && !/^[0-9a-f]{56}$/.test(carrierKeyHash))
    throw new Error("--carrier-key-hash must be 56 lower-case hexadecimal characters");

  const blueprint = loadBlueprint(resolve(ROOT, "contracts/cardano/plutus.json"));
  const file = resolve(ROOT, "deployments", `${network}.json`);
  const deployment = existsSync(file)
    ? parseDeployment(JSON.parse(readFileSync(file, "utf8")))
    : emptyDeployment(network, blueprint);
  // Stops before anything is submitted if a recorded validator has changed. A changed title
  // stops every run but the one that is told to replace it.
  checkFrozen(deployment, blueprint, network);
  if (!redeployTitle) assertTitleFrozen(deployment, blueprint);

  const chain = chainFor(network);
  const deployer = await openWallet(network, "deployer", chain);
  const context: Context = { network, chain, deployer, file, deployment, blueprint };
  console.log(`Deploying to Cardano ${network} from ${deployer.address}\n`);
  await topUpDevnet(context);

  if (only === undefined || only === "registry") {
    if (deployment.registry) await checkRegistry(context);
    else await deployRegistry(context, carrierKeyHash);
  }
  if (only === undefined || only === "deposit") {
    if (deployment.deposit) await checkDeposit(context);
    else await deployDeposit(context);
  }
  if (only === "title")
    context.deployment = await deployTitle({
      ...publishing(context),
      deployment: context.deployment,
      blueprint,
      redeploy: redeployTitle,
      save: (updated) => {
        context.deployment = updated;
        save(context);
      },
    });
  else if (only === undefined) await reportTitle({ ...publishing(context), deployment: context.deployment });

  save(context);
  console.log(`\nWritten: deployments/${network}.json`);
});
