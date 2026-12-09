/*
 * pnpm registry:update --network preprod|devnet --datum <file.json> --admin admin-1 --admin admin-2 [--dry-run]
 *
 * Replaces the registry datum (DESIGN §5.2): spends the registry UTxO, found by its auth NFT,
 * with the `Update` redeemer through the recorded reference script, and writes the new datum to
 * the continuing output. Each admin key given signs; the fee sponsor pays the fee and collateral
 * and signs last. Fewer admin signatures than the current threshold make the validator refuse,
 * so the build fails evaluation and nothing is submitted.
 *
 * The datum file holds { version, carriers: [{ keyHash, code }], banks, admins, threshold },
 * checked here with the validator's rules before anything is built.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import {
  assertRegistryDatum,
  constr,
  decodeRegistryDatum,
  encodeRegistryDatum,
  parseDeployment,
  type RegistryDatum,
} from "@clearshade/cardano";
import { core, MeshTxBuilder } from "@meshsdk/core";
import { z } from "zod";

import { ada, chainFor, isPureAda, lovelaceOf, txLink, waitForTx } from "./lib/chain.js";
import { cliOptions, loadEnv, parseNetwork, ROOT, run } from "./lib/env.js";
import { ADMINS, openWallet, type Role } from "./lib/keys.js";

const DatumFileSchema = z.strictObject({
  version: z.number().int(),
  carriers: z.array(z.strictObject({ keyHash: z.string(), code: z.string() })),
  banks: z.array(z.string()),
  admins: z.array(z.string()),
  threshold: z.number().int(),
});

const MIN_COLLATERAL = 5_000_000n;

run(async () => {
  loadEnv();
  const options = cliOptions({
    network: { type: "string" },
    datum: { type: "string" },
    admin: { type: "string", multiple: true },
    "dry-run": { type: "boolean" },
  });
  const network = parseNetwork(options.network);
  if (!options.datum) throw new Error("--datum <file.json> is required");
  const admins = options.admin ?? [];
  for (const admin of admins)
    if (!ADMINS.includes(admin as Role))
      throw new Error(`--admin must be one of ${ADMINS.join(", ")}, not ${admin}`);
  if (new Set(admins).size !== admins.length) throw new Error("each --admin may be given once");

  const next: RegistryDatum = assertRegistryDatum(
    DatumFileSchema.parse(
      JSON.parse(readFileSync(resolve(process.env.INIT_CWD ?? process.cwd(), options.datum), "utf8")),
    ),
  );

  const deployment = parseDeployment(
    JSON.parse(readFileSync(resolve(ROOT, "deployments", `${network}.json`), "utf8")),
  );
  const registry = deployment.registry;
  if (!registry) throw new Error(`no registry is recorded in deployments/${network}.json`);

  const chain = chainFor(network);
  const holders = await chain.fetchAddressUTxOs(
    registry.address,
    `${registry.policyId}${registry.assetName}`,
  );
  const [current] = holders;
  if (!current || holders.length !== 1)
    throw new Error(
      `expected one UTxO holding the registry NFT at ${registry.address}, found ${holders.length}`,
    );
  if (!current.output.plutusData) throw new Error("the registry UTxO has no inline datum");
  const before = decodeRegistryDatum(
    core.fromPlutusDataToJson(core.deserializePlutusData(current.output.plutusData)),
  );

  const signers = await Promise.all(admins.map((role) => openWallet(network, role as Role, chain)));
  const counted = signers.filter((signer) => before.admins.includes(signer.keyHash)).length;
  console.log(`Registry version ${before.version} -> ${next.version}`);
  console.log(
    `  admins signing: ${admins.join(", ") || "none"} (${counted} of the ${before.threshold} needed)`,
  );
  if (counted < before.threshold)
    console.log("  fewer signatures than the threshold: the validator will refuse this update");

  const sponsor = await openWallet(network, "fee-sponsor", chain);
  const sponsorUtxos = await sponsor.wallet.getUtxos();
  const collateral = sponsorUtxos.find((utxo) => isPureAda(utxo) && lovelaceOf(utxo) >= MIN_COLLATERAL);
  if (!collateral)
    throw new Error(`the fee sponsor has no pure-ADA UTxO of at least ${ada(MIN_COLLATERAL)} for collateral`);

  const builder = new MeshTxBuilder({ fetcher: chain, submitter: chain, evaluator: chain })
    .spendingPlutusScriptV3()
    .txIn(current.input.txHash, current.input.outputIndex, current.output.amount, current.output.address)
    .txInInlineDatumPresent()
    .txInRedeemerValue(constr(0), "JSON")
    .spendingTxInReference(registry.referenceScript.txHash, registry.referenceScript.outputIndex)
    .txOut(registry.address, current.output.amount)
    .txOutInlineDatumValue(encodeRegistryDatum(next), "JSON");
  for (const signer of signers) builder.requiredSignerHash(signer.keyHash);
  // The build evaluates the scripts: with too few admin signatures it fails here.
  const unsigned = await builder
    .txInCollateral(
      collateral.input.txHash,
      collateral.input.outputIndex,
      collateral.output.amount,
      collateral.output.address,
    )
    .changeAddress(sponsor.address)
    .selectUtxosFrom(sponsorUtxos)
    .complete();

  if (options["dry-run"]) {
    console.log("  dry run: the transaction builds and evaluates; nothing was submitted");
    return;
  }

  let tx = unsigned;
  for (const signer of signers) tx = await signer.wallet.signTx(tx, true);
  tx = await sponsor.wallet.signTx(tx, true);
  const txHash = await chain.submitTx(tx);
  console.log(`  submitted: ${txLink(network, txHash)}`);
  await waitForTx(chain, txHash);
  console.log("  confirmed: the registry datum is updated");
});
