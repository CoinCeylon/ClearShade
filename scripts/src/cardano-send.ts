/*
 * pnpm cardano:send --network preprod|devnet --from <role> --to <role> --ada <amount>
 *
 * Moves test ADA between two of this project's own test wallets, for when the faucet funded one
 * role and another needs some. Only ADA moves; the sender pays the fee and keeps the change.
 * Test networks only: a role's key exists only under .keys/<network>/.
 */
import { MeshTxBuilder } from "@meshsdk/core";

import { ada, chainFor, txLink, waitForTx } from "./lib/chain.js";
import { cliOptions, loadEnv, parseNetwork, run } from "./lib/env.js";
import { openWallet, readKey, ROLES, type Role } from "./lib/keys.js";

/** Most a single run may move: far more than any role here needs. */
const MAX_ADA = 5_000;

function role(value: string | undefined, flag: string): Role {
  if (!value || !(ROLES as readonly string[]).includes(value))
    throw new Error(`--${flag} must be one of ${ROLES.join(", ")}`);
  return value as Role;
}

run(async () => {
  loadEnv();
  const options = cliOptions({
    network: { type: "string" },
    from: { type: "string" },
    to: { type: "string" },
    ada: { type: "string" },
  });
  const network = parseNetwork(options.network);
  const from = role(options.from, "from");
  const to = role(options.to, "to");
  if (from === to) throw new Error("--from and --to must be different roles");
  const amount = Number(options.ada);
  if (!Number.isInteger(amount) || amount < 2 || amount > MAX_ADA)
    throw new Error(`--ada must be a whole number from 2 to ${MAX_ADA}`);
  const lovelace = BigInt(amount) * 1_000_000n;

  const chain = chainFor(network);
  const sender = await openWallet(network, from, chain);
  const recipient = readKey(network, to).address;

  const unsigned = await new MeshTxBuilder({ fetcher: chain, submitter: chain })
    .txOut(recipient, [{ unit: "lovelace", quantity: lovelace.toString() }])
    .changeAddress(sender.address)
    .selectUtxosFrom(await sender.wallet.getUtxos())
    .complete();
  const txHash = await chain.submitTx(await sender.wallet.signTx(unsigned, false));
  console.log(`Sent ${ada(lovelace)} from ${from} to ${to} on ${network}: ${txLink(network, txHash)}`);
  await waitForTx(chain, txHash);
  console.log("Confirmed.");
});
