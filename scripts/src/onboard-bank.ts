import { randomBytes } from "node:crypto";

import { cliOptions, ROOT, run } from "./lib/env.js";
import { gitIgnores, hasKey, readKey } from "./lib/keys.js";
import { formatSteps, onboardBank, parseBank, type PeerStyle } from "./lib/onboard-bank.js";

/*
 * pnpm onboard:bank --bank <bank-a|bank-b|bank-c> [--network preview|undeployed] [--peers local|compose] (#40)
 *
 * Prepares what one bank's node needs under .keys/ and records the bank with the consortium.
 * Run it as often as you like: what is there is left alone, and a secret is never overwritten
 * or printed. See lib/onboard-bank.ts for the files.
 *
 * This command works on files only. The three steps that need a network are reported as "todo"
 * with the command that does each: the member tree on Midnight (pnpm deploy:midnight), Bank C
 * in the registry on Cardano (pnpm registry:update) and the platform API key (POST /v1/api-keys).
 *
 *   --peers local     the other banks' nodes are at http://127.0.0.1:4101..4103 (pnpm banks:dev)
 *   --peers compose   they are at http://bank-a:4101 and so on (pnpm banks:up)
 */

const MIDNIGHT_NETWORKS = ["preview", "undeployed"];

run(async () => {
  const values = cliOptions({
    bank: { type: "string" },
    network: { type: "string", default: "preview" },
    peers: { type: "string", default: "local" },
  });
  const bank = parseBank(values.bank);
  if (!MIDNIGHT_NETWORKS.includes(values.network))
    throw new Error(`--network must be one of ${MIDNIGHT_NETWORKS.join(", ")} (test networks only)`);
  if (values.peers !== "local" && values.peers !== "compose")
    throw new Error("--peers must be local or compose");
  const peers: PeerStyle = values.peers;
  const network = values.network === "undeployed" ? "undeployed" : "preview";

  // The compiled contract's own pure circuits: the tag and the leaf exactly as the registry computes them.
  const { pureCircuits } = await import("@clearshade/financing-registry");
  const steps = await onboardBank(bank, {
    root: ROOT,
    isIgnored: gitIgnores,
    randomBytes: (length) => Uint8Array.from(randomBytes(length)),
    derive: (memberSecret) => {
      const auditTag = pureCircuits.auditTag(memberSecret);
      return { auditTag, leaf: pureCircuits.memberLeaf(auditTag) };
    },
    peers,
    network,
    // Public: Bank C's member key hash, as pnpm keys:generate recorded it.
    bankCKeyHash: hasKey("preprod", "bank-c-member")
      ? readKey("preprod", "bank-c-member").keyHash
      : undefined,
  });
  for (const line of formatSteps(bank, steps)) console.log(line);
});
