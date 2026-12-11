/*
 * For the tests of the AI check's endpoints and storage: a seeded database with the exporter's
 * custody key, a title that exporter holds, one it does not, and a second exporter; and an API with
 * a folder for sealed files and a queue that only remembers what it was given.
 *
 * Every key here is fixed bytes made in this file (32 bytes of 0x05, 0x06, 0x07): keys to nothing.
 */
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { normaliseBlNumber } from "@clearshade/shared";
import type { InjectOptions } from "fastify";

import { buildApp, type App, type AppDeps } from "../../src/app.js";
import { hashPassword } from "../../src/auth/password.js";
import { seedCustodyKeys } from "../../src/custody/index.js";
import { directoryDocumentFiles } from "../../src/documents/files.js";
import {
  call,
  PASSWORD,
  seededDatabase,
  signIn,
  START,
  type Seeded,
  type SignedIn,
} from "../auth/harness.js";
import { fixedBytes } from "../db/harness.js";
import { LogCapture, passingChecks, testConfig } from "../helpers.js";
import type { TitleFacts } from "../../../worker/src/checks/rules/index.js";
import { titleFor } from "../../../worker/test/checks/extraction-fixtures.js";

export const DOCUMENT_KEY = Buffer.alloc(32, 5);
export const OTHER_DOCUMENT_KEY = Buffer.alloc(32, 7);
const CUSTODY_KEY = Buffer.alloc(32, 6);

/** The title the demo exporter holds, and one it does not. */
export const TITLE_ID = "5e".repeat(32);
export const OTHER_TITLE_ID = "6f".repeat(32);
/** Nobody's title. */
export const NO_TITLE_ID = "70".repeat(32);

export const OTHER_EXPORTER_EMAIL = "clerk@other-exports.clearshade.test";

/** What the carrier issued the demo title with: the fixture bill of lading, its vessel and voyage. */
export const ISSUED: TitleFacts = titleFor("bill-of-lading.pdf");
/** The salt of the bill number: fixed bytes, 32 of 0x03. No event may ever carry it. */
export const BL_SALT = "03".repeat(32);

/** A title's datum as the indexer stores it in `titles.datum` (`datumToJson` of the worker). */
export function indexedDatum(carrier: string, holder: string, docCommitment: string) {
  return {
    version: "1",
    carrier,
    blCommitment: "b1".repeat(32),
    docCommitment,
    holder,
    status: { kind: "Active" },
  };
}

export type World = Seeded & {
  /** Organisation IDs by slug. */
  org: Record<string, string>;
  exporterUserId: string;
  holderKeyHash: string;
  /** A fresh, empty folder for sealed files. */
  folder: string;
  cleanUp(): Promise<void>;
};

export async function checkWorld(url: string): Promise<World> {
  const seeded = await seededDatabase(url);
  const { admin } = seeded.database;
  const report = await seedCustodyKeys(seeded.db, {
    masterKey: CUSTODY_KEY,
    version: 1,
    random: fixedBytes(),
    now: START,
    print: () => undefined,
  });
  const holderKeyHash = report.find((entry) => entry.purpose === "holder")?.keyHash ?? "";
  const carrierKeyHash = report.find((entry) => entry.purpose === "carrier_member")?.keyHash ?? "";

  // A second exporter, who holds nothing.
  const other = await admin.query<{ id: string }>(
    "insert into organisations (slug, name, kind, country) values ('other-exports', 'Other Exports (Kandy)', 'exporter', 'LK') returning id",
  );
  const otherUser = await admin.query<{ id: string }>(
    "insert into users (email, password_hash, display_name) values ($1, $2, 'Other exporter clerk') returning id",
    [OTHER_EXPORTER_EMAIL, await hashPassword(PASSWORD)],
  );
  await admin.query("insert into memberships (user_id, organisation_id, role) values ($1, $2, 'exporter')", [
    otherUser.rows[0]?.id,
    other.rows[0]?.id,
  ]);

  const organisations = await admin.query<{ slug: string; id: string }>("select slug, id from organisations");
  const org = Object.fromEntries(organisations.rows.map((row) => [row.slug, row.id]));
  const exporter = await admin.query<{ id: string }>(
    "select id from users where email = 'exporter@demo.clearshade.test'",
  );

  // Each title as the platform holds it once the indexer has read it from the chain: the carrier's
  // issue data, and the datum in the form the indexer stores (apps/worker/src/indexer). The demo
  // exporter's title commits to the fixture bill of lading, so rule R11 can be decided on it.
  const title = (titleId: string, holder: string, bill: string) =>
    admin.query(
      `insert into titles (title_id, carrier_org_id, carrier_key_hash, holder_key_hash, status, bl_number, carrier_code, bl_number_normalised, bl_details, bl_salt, doc_salt, doc_sha256, datum)
       values ($1, $2, $3, $4, 'active', $5, 'DEMO', $6, $7, $8, $9, $10, $11)`,
      [
        titleId,
        org["demo-ocean-line"],
        carrierKeyHash,
        holder,
        bill,
        // As the platform normalises a bill number at issue (@clearshade/shared), for the B/L lookup.
        normaliseBlNumber(bill),
        JSON.stringify({ vessel: { name: ISSUED.vessel }, voyage: ISSUED.voyage }),
        BL_SALT,
        ISSUED.docSalt,
        "c2".repeat(32),
        JSON.stringify(indexedDatum(carrierKeyHash, holder, ISSUED.docCommitment)),
      ],
    );
  await title(TITLE_ID, holderKeyHash, "CS-DOL-000123");
  // Held by a key that is nobody's custody key here.
  await title(OTHER_TITLE_ID, "cd".repeat(28), "CS-DOL-000999");

  const folder = mkdtempSync(join(tmpdir(), "cs-documents-"));
  return {
    ...seeded,
    org,
    exporterUserId: exporter.rows[0]?.id ?? "",
    holderKeyHash,
    folder,
    cleanUp: async () => {
      rmSync(folder, { recursive: true, force: true });
      await seeded.database.drop();
    },
  };
}

/** The world's database as the runtime role, the way pg-boss is given a connection. */
export function runtimeConnection(world: World, url: string): { connectionString: string; options: string } {
  const address = new URL(url);
  address.pathname = `/${world.database.name}`;
  return { connectionString: address.href, options: "-c role=clearshade_app" };
}

/** The bill numbers of the two titles, as their carrier printed them. */
export const BL_NUMBER = "CS-DOL-000123";
export const OTHER_BL_NUMBER = "CS-DOL-000999";

/** A report's text for a check made by hand, and a signature of the right form that signs nothing. */
export const HAND_MADE_REPORT = '{"outcome":"pass","schema":"clearshade.check/v1"}';
export const HAND_MADE_SIGNATURE = "5b".repeat(64);

/**
 * A completed check of a title, written straight into the database: a whole report as 0005 requires,
 * with fixed, fictional parts. For tests that need a completed check and not the worker that makes one.
 */
export async function completedCheck(world: World, titleId: string, organisationId: string): Promise<string> {
  const { rows } = await world.database.admin.query<{ id: string }>(
    `insert into ai_checks (title_id, requested_by, organisation_id, status, outcome, extraction, report_json,
       report_canonical, report_hash, signature, signer_public_key, ruleset_version, model_id, completed_at)
     values ($1, $2, $3, 'completed', 'pass', '{}', $4::text::jsonb, $4::text,
             encode(sha256(convert_to($4::text, 'UTF8')), 'hex'), $5, $6, 'test', 'test', now())
     returning id`,
    [titleId, world.exporterUserId, organisationId, HAND_MADE_REPORT, HAND_MADE_SIGNATURE, "5c".repeat(32)],
  );
  return rows[0]?.id ?? "";
}

/** A queue that keeps the check IDs it was given, or fails when told to. */
export function rememberingQueue() {
  const queued: string[] = [];
  let failing = false;
  return {
    queued,
    failNext: () => (failing = true),
    enqueue: (checkId: string) => {
      if (failing) {
        failing = false;
        return Promise.reject(new Error("the queue is away: postgres://user:secret@queue/db"));
      }
      queued.push(checkId);
      return Promise.resolve();
    },
  };
}

export type CheckApp = {
  app: App;
  logs: LogCapture;
  advance(ms: number): void;
  queue: ReturnType<typeof rememberingQueue>;
};

let appCount = 0;
// One clock for every API of a test file: an API started later is later, as a restarted one would be,
// so "the latest document" means the same across the apps of a file.
let now = START.getTime();

/** An API on the world's database, with document storage and a queue. `deps` replaces any of them. */
export async function checkApp(
  world: World,
  options: {
    env?: Record<string, string>;
    deps?: Partial<AppDeps>;
    noQueue?: boolean;
    noFiles?: boolean;
  } = {},
): Promise<CheckApp> {
  const logs = new LogCapture();
  appCount += 1;
  const offset = appCount;
  let randomCall = 0;
  const queue = rememberingQueue();
  const app = await buildApp(
    testConfig({
      LOG_LEVEL: "trace",
      DOCUMENT_ENCRYPTION_KEY: DOCUMENT_KEY.toString("base64"),
      ...options.env,
    }),
    {
      pool: { query: (text) => world.database.app.query(text), end: () => Promise.resolve() },
      db: world.db,
      readiness: passingChecks(),
      logStream: logs,
      now: () => new Date(now),
      // Bytes worked out from the app's number and the call's: the same on every run, and never the
      // same twice, so that no two sessions or IVs collide. No real token or IV is made.
      random: (size) => {
        randomCall += 1;
        const bytes = new Uint8Array(size);
        for (let filled = 0, block = 0; filled < size; block += 1) {
          const part = createHash("sha256").update(`test-bytes:${offset}:${randomCall}:${block}`).digest();
          bytes.set(part.subarray(0, Math.min(part.length, size - filled)), filled);
          filled += part.length;
        }
        return bytes;
      },
      ...(options.noFiles === true ? {} : { documentFiles: directoryDocumentFiles(world.folder) }),
      ...(options.noQueue === true ? {} : { checkQueue: queue }),
      ...options.deps,
    },
  );
  return { app, logs, advance: (ms) => (now += ms), queue };
}

export const exporter = (app: App) => signIn(app, "exporter@demo.clearshade.test");
export const otherExporter = (app: App) => signIn(app, OTHER_EXPORTER_EMAIL);

/** Uploads bytes as a document of a title, the way the web app does. */
export function upload(
  app: App,
  who: Pick<SignedIn, "headers">,
  titleId: string,
  type: string,
  bytes: Uint8Array,
  options: { contentType?: string | null; filename?: string; headers?: Record<string, string> } = {},
): ReturnType<typeof call> {
  const query = new URLSearchParams({
    type,
    ...(options.filename === undefined ? {} : { filename: options.filename }),
  });
  const request: InjectOptions = {
    method: "POST",
    url: `/v1/titles/${titleId}/documents?${query.toString()}`,
    headers: {
      ...who.headers,
      ...(options.contentType === null ? {} : { "content-type": options.contentType ?? "application/pdf" }),
      ...options.headers,
    },
    payload: Buffer.from(bytes),
  };
  return call(app, request);
}

let keyCount = 0;
/** Starts a check on a title. Each call sends a new idempotency key unless one is given. */
export function startCheck(
  app: App,
  who: Pick<SignedIn, "headers">,
  titleId: string,
  key?: string,
): ReturnType<typeof call> {
  keyCount += 1;
  return call(app, {
    method: "POST",
    url: `/v1/titles/${titleId}/checks`,
    headers: { ...who.headers, "idempotency-key": key ?? `check-start-${keyCount}-0000` },
  });
}
