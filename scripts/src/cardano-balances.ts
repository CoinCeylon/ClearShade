/*
 * pnpm cardano:balances [--network preprod|devnet]
 *
 * The address and the tADA and tUSD-D balance of every role that has a key.
 */
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

import { DEPOSIT_ASSET_NAME, parseDeployment } from "@clearshade/cardano";

import { ada, chainFor, lovelaceOf } from "./lib/chain.js";
import { cliOptions, loadEnv, parseNetwork, ROOT, run } from "./lib/env.js";
import { hasKey, readKey, ROLES } from "./lib/keys.js";

run(async () => {
  loadEnv();
  const network = parseNetwork(cliOptions({ network: { type: "string" } }).network);
  const chain = chainFor(network);

  const file = resolve(ROOT, "deployments", `${network}.json`);
  const deposit = existsSync(file) ? parseDeployment(JSON.parse(readFileSync(file, "utf8"))).deposit : null;
  const tusd = deposit ? `${deposit.policyId}${DEPOSIT_ASSET_NAME}` : null;

  console.log(`Cardano ${network} balances:\n`);
  for (const role of ROLES) {
    if (!hasKey(network, role)) {
      console.log(`  ${role.padEnd(14)} no key yet`);
      continue;
    }
    const { address } = readKey(network, role);
    const utxos = await chain.fetchAddressUTxOs(address);
    const lovelace = utxos.reduce((sum, utxo) => sum + lovelaceOf(utxo), 0n);
    const deposits = tusd
      ? utxos.reduce(
          (sum, utxo) =>
            sum + BigInt(utxo.output.amount.find((asset) => asset.unit === tusd)?.quantity ?? "0"),
          0n,
        )
      : 0n;
    console.log(
      `  ${role.padEnd(14)} ${ada(lovelace).padStart(20)}  ${String(deposits).padStart(8)} tUSD-D  ${utxos.length} UTxOs  ${address}`,
    );
  }
});
