/*
 * The console on the real node, in a browser, with no network (#39):
 *
 *   pnpm turbo run build --filter=@clearshade/bank-console --filter=@clearshade/bank-node
 *   DATABASE_URL=postgres://<user>:<password>@127.0.0.1:<port>/<any database> \
 *     pnpm --filter @clearshade/bank-node console:preview
 *
 * then open http://bank-a.localhost:4101 and http://bank-c.localhost:4103.
 *
 * What is real: the node's own code for everything a browser touches. The server, the console
 * host and its Content-Security-Policy, sign-in, the session cookie, roles, the CSRF check,
 * idempotency keys, the audit log, every route under /api, the financing saga, the signing
 * policy, reconciliation, and a PostgreSQL database with the node's migrations.
 *
 * What is not: the two chains, the platform and the bank's Midnight wallet. They are the
 * stand-ins of the node's own tests (console-world.ts): a Cardano chain in memory, the registry
 * contract in its simulator, and a platform that builds the transactions the node then checks
 * and signs. Nothing leaves this machine and nothing here is, or looks like, a real deployment.
 * A transaction "lands" a few seconds after the node signs it. Time runs five times as fast as
 * the wall clock, from 15 January 2027, so a saga's waits are short. To see what only time
 * brings (a pledge that can be enforced, a claim that is renewed), type `jump 100` and Enter in
 * this terminal: both chains' clocks and the node's move 100 days on. No setting of the node is
 * involved: its rule for Enforce is the chain's own time, here as anywhere.
 *
 * It makes two throwaway databases on the server DATABASE_URL names (that user must be allowed
 * to create databases and roles) and drops them when it is stopped with Ctrl+C.
 *
 * TEST VALUES ONLY. The officers, their one password, every key and every secret are the fixed,
 * labelled values of the test files. The companies and amounts are made up.
 */
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { normaliseBlNumber } from "@clearshade/shared";

import type { Peer } from "../src/console/context.js";
import { tick } from "../src/console/flow.js";
import type { Fetch } from "../src/platform/client.js";
import { runReconciliation } from "../src/reconcile/job.js";
import {
  APPROVER,
  consoleWorld,
  LOAN_SYSTEM_KEY,
  OFFICER,
  PASSWORD,
  type ConsoleWorld,
} from "./console-world.js";
import { createTestDatabase } from "./database.js";
import { TEST_MNEMONIC_KEY_HASH } from "./helpers.js";
import { slotAt, TITLE_ID } from "./pledge-fixture.js";
import { BL_NUMBER, CARRIER_CODE, TITLE_DATUM, titleOnChain } from "./saga-world.js";

const say = (line = "") => process.stdout.write(`${line}\n`);

const here = dirname(fileURLToPath(import.meta.url));
const consoleDist = join(here, "..", "..", "bank-console", "dist");
if (!existsSync(join(consoleDist, "index.html"))) {
  process.stderr.write(
    'The console is not built. Run "pnpm turbo run build --filter=@clearshade/bank-console" first.\n',
  );
  process.exit(1);
}
if (!process.env.DATABASE_URL) {
  process.stderr.write(
    "Set DATABASE_URL to a PostgreSQL server on this machine whose user may create databases.\n",
  );
  process.exit(1);
}

/** How much faster than the wall clock the stand-in chains' time runs. */
const SPEED = 5;
const TICK_MS = 1_000;
/** Ticks between the node's signature and the transaction being on the chain, confirmed. */
const LANDS_AFTER_TICKS = 3;
const DAY_MS = 86_400_000;

/** TEST VALUE: the importer's key hash. */
const BUYER = "b0".repeat(28);
/** TEST VALUE: the secret the two nodes share for their messages, 32 bytes of 0x5c. */
const PEER_SECRET = Uint8Array.from(Buffer.alloc(32, 0x5c));
const BANK_C: Peer = {
  id: "bank-c",
  name: "Bank C (Hamburg)",
  keyHash: TEST_MNEMONIC_KEY_HASH,
  url: "http://bank-c.preview",
  secret: PEER_SECRET,
};
const BANK_A: Peer = {
  id: "bank-a",
  name: "Bank A (Colombo)",
  url: "http://bank-a.preview",
  secret: PEER_SECRET,
};

const PORTS = { a: 4101, c: 4103 } as const;
const origin = (bank: "a" | "c") => `http://bank-${bank}.localhost:${PORTS[bank]}`;

const lender = await createTestDatabase("preview_a");
const importer = await createTestDatabase("preview_c");

// Bank A's messages to Bank C's node go straight into it, as the network would carry them.
const peer: { world?: ConsoleWorld } = {};
const deliver: Fetch = async (url, init) => {
  if (peer.world === undefined) throw new TypeError("fetch failed");
  const response = await peer.world.node.app.inject({
    method: "POST",
    url: new URL(url).pathname,
    headers: init.headers as Record<string, string>,
    payload: typeof init.body === "string" ? init.body : "",
  });
  return new Response(response.statusCode === 204 ? null : response.body, { status: response.statusCode });
};
const a = await consoleWorld(lender.db, {
  peers: [BANK_C],
  peerFetch: deliver,
  env: {
    CONSOLE_DIST: consoleDist,
    CONSOLE_ORIGIN: origin("a"),
    BANK_DISPLAY_NAME: "Bank A (Colombo)",
    LOG_LEVEL: "warn",
  },
});
const importerWorld = await consoleWorld(importer.db, {
  bank: "bank-c",
  shared: a,
  peers: [BANK_A],
  env: {
    CONSOLE_DIST: consoleDist,
    CONSOLE_ORIGIN: origin("c"),
    BANK_DISPLAY_NAME: "Bank C (Hamburg)",
    LOG_LEVEL: "warn",
  },
});
peer.world = importerWorld;

/* --------------------------------------- the story --------------------------------------- */

// The platform's lookup by bill number knows the one bill of the story.
a.platform.titlesByBill.set(normaliseBlNumber(BL_NUMBER), TITLE_ID);
// One financing request waits in Bank A's inbox for an approver.
a.financingRequest();
// One loan from the bank's own loan system, secured by the claim alone, in another currency.
const booked = await a.node.app.inject({
  method: "POST",
  url: "/api/booking/loans",
  headers: { authorization: `Bearer ${LOAN_SYSTEM_KEY}` },
  payload: {
    reference: "LN-2027-0101",
    carrierCode: CARRIER_CODE,
    blNumber: "DEMO-2026-000555",
    client: "Galle Spice Traders",
    amount: "80000.00",
    currency: "GBP",
    tenorDays: 45,
  },
});
if (booked.statusCode !== 201) throw new Error(`the booking answered ${booked.statusCode}`);

/* ------------------------- the stand-in chains, moved by a timer ------------------------- */

type PledgeRequest = {
  lender: string;
  claimCommitment: string;
  reportHash: string;
  enforceableAfter: number;
};
/** The Pledge transactions the stand-in platform built, by its ID of each. */
const pledges = new Map<string, PledgeRequest>();
const buildPledge = a.platform.requestPledgeTransaction;
a.platform.requestPledgeTransaction = async (titleId, request, idempotencyKey) => {
  const tx = await buildPledge(titleId, request, idempotencyKey);
  pledges.set(tx.id, request);
  return tx;
};

/** Transactions the node has signed, and the ticks since. */
const waiting = new Map<string, number>();
const landedIds = new Set<string>();
let listingOffered = false;
let ticks = 0;
let busy = false;

async function step(): Promise<void> {
  ticks += 1;
  // One clock for the node and both stand-in chains.
  a.clock.advance(TICK_MS * SPEED);
  a.chain.tip = slotAt(a.clock.now());
  const seconds = BigInt(Math.floor(a.clock.now() / 1000));
  if (seconds > a.midnight.simulated.clock.seconds) a.midnight.simulated.clock.seconds = seconds;

  // A transaction the node signed lands a few ticks later, with its blocks on top.
  for (const { transactionId } of a.platform.witnesses)
    if (!landedIds.has(transactionId) && !waiting.has(transactionId)) waiting.set(transactionId, 0);
  for (const [id, age] of waiting) {
    if (age < LANDS_AFTER_TICKS) {
      waiting.set(id, age + 1);
      continue;
    }
    waiting.delete(id);
    landedIds.add(id);
    const built = a.platform.built.get(id);
    if (built === undefined) continue;
    const pledge = pledges.get(id);
    if (pledge === undefined) a.confirm(id);
    else {
      // The stand-in platform does not say what a Pledge leaves on the chain: this does.
      a.chain.land(built.txHash, 3);
      a.chain.setTitle(
        TITLE_ID,
        titleOnChain(
          {
            ...TITLE_DATUM,
            status: {
              kind: "Pledged",
              pledge: {
                lender: pledge.lender,
                claimCommitment: pledge.claimCommitment,
                reportHash: pledge.reportHash,
                enforceableAfter: BigInt(pledge.enforceableAfter),
              },
            },
          },
          { txHash: built.txHash, outputIndex: 0 },
        ),
      );
    }
  }

  // Once the title is pledged, the exporter proposes a bank-confirmed sale to Bank C's client.
  const title = await a.chain.titleByToken(TITLE_ID);
  if (!listingOffered && title?.datum.status.kind === "Pledged") {
    listingOffered = true;
    a.platform.listings.push({
      id: "lst-1",
      titleId: TITLE_ID,
      mode: "bank_confirmed",
      buyer: BUYER,
      expiresAt: a.clock.now() + 30 * DAY_MS,
      buyerBank: TEST_MNEMONIC_KEY_HASH,
    });
    say("[preview] The title is pledged. A bank-confirmed sale now waits on Bank A's Listings page.");
  }

  // What the node itself does on timers: the feed, the saga, its signed transactions, reconciliation.
  for (const world of [a, importerWorld]) {
    await world.runner.pollIntake();
    await world.runner.runDue();
    await tick(world.console);
    if (ticks % 30 === 0)
      await runReconciliation({ console: world.console, ...world.console.reconcile }, "timer");
  }
}

const timer = setInterval(() => {
  if (busy) return;
  busy = true;
  step()
    .catch((error: unknown) => {
      say(`[preview] a step failed: ${error instanceof Error ? error.message : "unknown error"}`);
    })
    .finally(() => {
      busy = false;
    });
}, TICK_MS);

await a.node.app.listen({ host: "127.0.0.1", port: PORTS.a });
await importerWorld.node.app.listen({ host: "127.0.0.1", port: PORTS.c });

say();
say("The console on the real bank node. The chains, the platform and the wallet are test stand-ins.");
say();
say(`  Bank A (lender)            ${origin("a")}`);
say(`  Bank C (importer's bank)   ${origin("c")}`);
say();
say("  Officers at both banks (TEST VALUES, from apps/bank-node/test/console-world.ts):");
say(`    ${APPROVER.email}   approver: may decide and sign`);
say(`    ${OFFICER.email}    officer: may read`);
say(`    password: ${PASSWORD}`);
say();
say("  Seeded at Bank A: one financing request in the inbox, and one loan of its own loan system.");
say(`  The bill of the request: carrier ${CARRIER_CODE}, number ${BL_NUMBER} (for the Check page).`);
say();
say("Type `jump 100` and Enter to move both chains 100 days on (for Enforce, and for a renewal).");
say("Stop with Ctrl+C: the two throwaway databases are dropped.");
say();

// `jump <days>` on the terminal moves the stand-in chains' time, and the node's clock with it.
process.stdin.setEncoding("utf8");
process.stdin.on("data", (text: string) => {
  for (const line of text.split("\n")) {
    const match = /^\s*jump\s+(\d{1,3})\s*$/.exec(line);
    if (match === null) continue;
    const days = Math.min(Number(match[1]), 365);
    a.clock.advance(days * DAY_MS);
    say(
      `[preview] ${days} days later: it is ${new Date(a.clock.now()).toISOString().slice(0, 10)} on both chains.`,
    );
  }
});

let stopping = false;
async function stop(): Promise<void> {
  if (stopping) return;
  stopping = true;
  clearInterval(timer);
  await a.close().catch(() => undefined);
  await importerWorld.close().catch(() => undefined);
  await lender.drop().catch(() => undefined);
  await importer.drop().catch(() => undefined);
  process.exit(0);
}
process.on("SIGINT", () => void stop());
process.on("SIGTERM", () => void stop());
