import { indexerLedgerSource, midnightConfigFromEnv, parseMidnightNetwork } from "@clearshade/midnight";

import { parseKey, runAudit } from "./lib/audit-claim.js";
import { cliOptions, loadEnv, ROOT, run } from "./lib/env.js";
import { gitIgnores } from "./lib/keys.js";
import { deploymentRelativePath, readDeployment } from "./lib/registry-files.js";

/*
 * pnpm audit:claim --network preview --key <64 hex> (#27, item 5; DESIGN §6.5)
 *
 * For the consortium auditor only, under consortium rules: says which member bank registered
 * the claim under a shipment key. The key comes from the member bank that raises the dispute.
 *
 * It reads the claim from the Midnight indexer and sends no transaction; it needs no wallet and
 * no secret of any bank. It needs the consortium's own records, which git ignores:
 *
 *   .keys/consortium/audit-tags.json   each member's audit tag     (pnpm onboard:bank, pnpm deploy:midnight)
 *   .keys/consortium/members.json      each member's leaf and index
 *
 * It prints the party, or "no member matches", and appends the result with the time to
 * .keys/consortium/audit-log.jsonl. An audit tag is never printed or logged: a leaked tag lets
 * anyone identify that bank's claims.
 */

run(async () => {
  const values = cliOptions({ network: { type: "string" }, key: { type: "string" } });
  // Both are checked before anything is read: a refusal needs no settings and no records.
  const network = parseMidnightNetwork(values.network ?? "preview");
  const key = parseKey(values.key);
  loadEnv();

  const deployment = readDeployment(network);
  if (!deployment)
    throw new Error(
      `no ${deploymentRelativePath(network)}: run \`pnpm deploy:midnight --network ${network}\` first`,
    );
  const config = midnightConfigFromEnv(network, process.env);
  console.log(`Midnight ${network}: financing_registry at ${deployment.contractAddress}`);
  await runAudit({
    source: indexerLedgerSource(config),
    place: { root: ROOT, isIgnored: gitIgnores },
    network,
    contractAddress: deployment.contractAddress,
    key,
    now: () => new Date(),
    log: (line) => console.log(line),
  });
});
