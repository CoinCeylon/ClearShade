/*
 * Starts the three stand-in bank nodes of the demo, each serving the same built console:
 *
 *   pnpm turbo run build --filter=@clearshade/bank-console    (builds the node's console host too)
 *   pnpm --filter @clearshade/bank-console stand-in
 *
 * Each node answers on its own host name. Browsers do not keep cookies apart by port, so a session
 * cookie set for "localhost:4101" would also be sent to the web app on "localhost:3000". Chrome and
 * Firefox resolve every "*.localhost" name to this machine without any setup.
 *
 * The officers' passwords are made afresh on every start and printed once below. To choose one,
 * set STAND_IN_OFFICER_PASSWORD in your shell; it is then used for all three and not printed.
 */
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { buildStandIn, STAND_IN_BANKS, type StandInBankId } from "./stand-in.ts";
import { createRegistry } from "./stand-in-financing.ts";

const consoleDist = join(dirname(fileURLToPath(import.meta.url)), "..", "dist");
if (!existsSync(join(consoleDist, "index.html"))) {
  process.stderr.write(
    'The console is not built. Run "pnpm turbo run build --filter=@clearshade/bank-console" first.\n',
  );
  process.exit(1);
}

const chosen = process.env.STAND_IN_OFFICER_PASSWORD;
if (chosen !== undefined && chosen.length < 12) {
  process.stderr.write("STAND_IN_OFFICER_PASSWORD must be at least 12 characters.\n");
  process.exit(1);
}

// One registry for the three banks, as there is one financing registry on Midnight.
const registry = createRegistry(Date.now());

const lines = ["", "Stand-in bank nodes (fictional officers, held in memory, test networks only):", ""];
for (const bankId of Object.keys(STAND_IN_BANKS) as StandInBankId[]) {
  const bank = STAND_IN_BANKS[bankId];
  const password = chosen ?? randomBytes(12).toString("base64url");
  const host = `${bankId}.localhost:${bank.port}`;
  const app = await buildStandIn({ bankId, password, consoleDist, canonicalHost: host, registry });
  await app.listen({ host: "127.0.0.1", port: bank.port });
  lines.push(
    `  ${bank.displayName}`,
    `    address   http://${host}`,
    `    email     ${bank.officer.email}`,
    `    password  ${chosen === undefined ? password : "(from STAND_IN_OFFICER_PASSWORD)"}`,
    "",
  );
}
lines.push("Stop with Ctrl+C.", "");
process.stdout.write(lines.join("\n"));
