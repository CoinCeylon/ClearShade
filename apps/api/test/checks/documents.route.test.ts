import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import { hex, openDocument, SealMetadata, sha256, utf8 } from "@clearshade/shared";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import type { App } from "../../src/app.js";
import { LIMITS } from "../../src/auth/rate-limit.js";
import { directoryDocumentFiles } from "../../src/documents/files.js";
import { storedFilename } from "../../src/routes/v1/documents.js";
import { auditRows, bearer, call, EMAIL, signIn, WEB } from "../auth/harness.js";
import { dumpEverything, findTestDatabase } from "../db/harness.js";
import { expectProblem } from "../helpers.js";
import {
  checkApp,
  checkWorld,
  DOCUMENT_KEY,
  exporter,
  NO_TITLE_ID,
  OTHER_DOCUMENT_KEY,
  OTHER_TITLE_ID,
  otherExporter,
  TITLE_ID,
  upload,
  type CheckApp,
  type World,
} from "./harness.js";

const found = await findTestDatabase();

/* Fictional documents: a few bytes that begin as a PDF does. Nothing here is a real trade document. */
const MARK = "DEMO-TEA-EXPORTERS-INVOICE-TOTAL-USD-48500";
const PDF = utf8(`%PDF-1.7\n% a fictional invoice of Demo Tea Exporters ${MARK}\n%%EOF\n`);
const KEY = { bytes: Uint8Array.from(DOCUMENT_KEY), version: 1 };

/** Every file under a folder. */
function filesUnder(folder: string): string[] {
  return readdirSync(folder, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? filesUnder(join(folder, entry.name)) : [join(folder, entry.name)],
  );
}

describe.skipIf(!found.ok)("POST /v1/titles/{id}/documents", () => {
  let world: World;
  let api: CheckApp;
  let app: App;

  beforeAll(async () => {
    if (!found.ok) return;
    world = await checkWorld(found.url);
  });
  afterAll(async () => {
    await world?.cleanUp();
  });
  afterEach(async () => {
    await app?.close();
  });
  const start = async (options: Parameters<typeof checkApp>[1] = {}) => {
    api = await checkApp(world, options);
    app = api.app;
  };
  const documentRows = async () =>
    (
      await world.database.admin.query<{
        id: string;
        title_id: string;
        organisation_id: string;
        type: string;
        filename: string;
        sha256: string;
        size_bytes: string;
        storage_key: string;
        encryption: unknown;
      }>("select * from documents order by created_at, id")
    ).rows;

  describe("a PDF from the exporter that holds the title", () => {
    it("is stored: 201 with the document's ID and the SHA-256 of the file", async () => {
      await start();
      const who = await exporter(app);
      const before = (await documentRows()).length;
      const response = await upload(app, who, TITLE_ID, "invoice", PDF, { filename: "invoice 0042.pdf" });
      expect(response.statusCode).toBe(201);
      expect(response.headers["cache-control"]).toBe("no-store");
      const body = response.json<{ documentId: string; sha256: string }>();
      expect(Object.keys(body).sort()).toEqual(["documentId", "sha256"]);
      expect(body.sha256).toBe(hex(sha256(PDF)));
      expect(body.documentId).toMatch(/^[0-9a-f-]{36}$/);

      const rows = await documentRows();
      expect(rows).toHaveLength(before + 1);
      const row = rows.find((candidate) => candidate.id === body.documentId);
      expect(row).toMatchObject({
        title_id: TITLE_ID,
        organisation_id: world.org["demo-tea-exports"],
        type: "invoice",
        filename: "invoice 0042.pdf",
        sha256: body.sha256,
        size_bytes: String(PDF.length),
        storage_key: body.documentId,
      });
    });

    it("the stored file is ciphertext, not a readable PDF, and opens only with the document key", async () => {
      await start();
      const who = await exporter(app);
      const before = new Set(filesUnder(world.folder));
      const { documentId, sha256: digest } = (await upload(app, who, TITLE_ID, "packing_list", PDF)).json<{
        documentId: string;
        sha256: string;
      }>();
      const written = filesUnder(world.folder).filter((path) => !before.has(path));
      expect(written).toEqual([join(world.folder, documentId.slice(0, 2), `${documentId}.sealed`)]);
      const stored = readFileSync(written[0] ?? "");
      // Not the file, and nothing of it: no PDF header, no text of the document.
      expect(stored.length).toBe(PDF.length);
      expect(stored.subarray(0, 5).toString("latin1")).not.toBe("%PDF-");
      expect(stored.includes(Buffer.from("%PDF"))).toBe(false);
      expect(stored.includes(Buffer.from(MARK))).toBe(false);
      expect(stored.includes(Buffer.from("Demo Tea"))).toBe(false);
      // Readable by this user only.
      expect(statSync(written[0] ?? "").mode & 0o077).toBe(0);

      const row = (await documentRows()).find((candidate) => candidate.id === documentId);
      const encryption = SealMetadata.parse(row?.encryption);
      expect(encryption).toMatchObject({ algorithm: "AES-256-GCM", keyVersion: 1 });
      expect(Object.keys(encryption).sort()).toEqual(["algorithm", "iv", "keyVersion", "tag"]);
      const identity = { documentId, titleId: TITLE_ID, type: "packing_list" as const, sha256: digest };
      expect(hex(await openDocument(KEY, identity, stored, row?.encryption))).toBe(hex(PDF));
      // Another key, or the same file claimed for another document, does not open it.
      await expect(
        openDocument(
          { bytes: Uint8Array.from(OTHER_DOCUMENT_KEY), version: 1 },
          identity,
          stored,
          row?.encryption,
        ),
      ).rejects.toThrow("seal: cannot-open");
      await expect(
        openDocument(KEY, { ...identity, type: "invoice" }, stored, row?.encryption),
      ).rejects.toThrow("seal: cannot-open");
    });

    it("neither the database, nor the logs, nor the audit log holds the file, its text or the key", async () => {
      await start();
      const who = await exporter(app);
      const response = await upload(app, who, TITLE_ID, "lc_terms", PDF, { filename: "terms.pdf" });
      expect(response.statusCode).toBe(201);
      const everything = await dumpEverything(world.database.admin);
      const logs = api.logs.text;
      for (const [name, text] of [
        ["database", everything],
        ["logs", logs],
      ] as const) {
        expect(text, name).not.toContain(MARK);
        expect(text, name).not.toContain("%PDF");
        expect(text, name).not.toContain(Buffer.from(PDF).toString("base64").slice(0, 24));
        expect(text, name).not.toContain(DOCUMENT_KEY.toString("base64"));
        expect(text, name).not.toContain(DOCUMENT_KEY.toString("hex"));
      }
      // What is logged: IDs, the type and the size.
      const line = api.logs.records().find((record) => record.msg === "document stored");
      expect(Object.keys(line ?? {}).sort()).toEqual(
        [
          "documentId",
          "documentType",
          "level",
          "msg",
          "pid",
          "hostname",
          "requestId",
          "sizeBytes",
          "time",
          "titleId",
        ].sort(),
      );
      const audit = (await auditRows(world)).filter((row) => row.action === "document.upload").at(-1);
      expect(audit).toMatchObject({
        outcome: "success",
        actor_type: "user",
        target_type: "document",
        target_id: response.json<{ documentId: string }>().documentId,
        details: {
          titleId: TITLE_ID,
          documentType: "lc_terms",
          sha256: hex(sha256(PDF)),
          sizeBytes: PDF.length,
        },
      });
      expect(JSON.stringify(audit)).not.toContain("terms.pdf");
    });

    it("a later upload of the same type is a new document; the earlier one is kept", async () => {
      await start();
      const who = await exporter(app);
      const first = (await upload(app, who, TITLE_ID, "bill_of_lading", PDF)).json<{ documentId: string }>();
      api.advance(1000);
      const corrected = utf8(`%PDF-1.7\n% the corrected bill of lading\n`);
      const second = (await upload(app, who, TITLE_ID, "bill_of_lading", corrected)).json<{
        documentId: string;
        sha256: string;
      }>();
      expect(second.documentId).not.toBe(first.documentId);
      expect(second.sha256).toBe(hex(sha256(corrected)));
      const bills = (await documentRows()).filter((row) => row.type === "bill_of_lading");
      expect(bills.map((row) => row.id)).toEqual([first.documentId, second.documentId]);
      // Each has an IV of its own.
      const ivs = bills.map((row) => SealMetadata.parse(row.encryption).iv);
      expect(new Set(ivs).size).toBe(2);
    });

    it("accepts a file of exactly 10 MiB, and gives the file name it was given a safe form", async () => {
      await start();
      const who = await exporter(app);
      const largest = new Uint8Array(10 * 1024 * 1024).fill(0x20);
      largest.set(utf8("%PDF-1.7\n"));
      const response = await upload(app, who, TITLE_ID, "invoice", largest, {
        filename: "../../etc/passwd\u0000\u202E.pdf",
      });
      expect(response.statusCode).toBe(201);
      const row = (await documentRows()).find(
        (candidate) => candidate.id === response.json<{ documentId: string }>().documentId,
      );
      expect(row?.size_bytes).toBe(String(largest.length));
      expect(row?.filename).toBe(".. .. etc passwd .pdf");
      // The name is only a label: the file is where its ID says, and nowhere else.
      expect(existsSync(join(world.folder, "..", "etc"))).toBe(false);
    });
  });

  describe("what is not a PDF, or is too large", () => {
    const refused = async (bytes: Uint8Array, options: Parameters<typeof upload>[5] = {}) => {
      const who = await exporter(app);
      const rows = (await documentRows()).length;
      const files = filesUnder(world.folder).length;
      const response = await upload(app, who, TITLE_ID, "invoice", bytes, options);
      // Nothing was stored, in the database or in the folder.
      expect((await documentRows()).length).toBe(rows);
      expect(filesUnder(world.folder).length).toBe(files);
      return response;
    };

    it.each([
      ["a PNG called a PDF", Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3])],
      ["a ZIP called a PDF", utf8("PK\u0003\u0004 not a pdf")],
      ["a page of HTML that mentions %PDF-", utf8("<html><body>%PDF-1.7</body></html>")],
      ["a PDF header after a space", utf8(" %PDF-1.7\n")],
      ["a PDF header in lower case", utf8("%pdf-1.7\n")],
      ["four bytes", utf8("%PDF")],
      ["an empty body", new Uint8Array(0)],
    ])("415 for %s: the file's own bytes decide, not what the request calls it", async (_, bytes) => {
      await start();
      const problem = expectProblem(await refused(bytes), 415, "unsupported-media-type");
      // The answer says why, and nothing of what was sent.
      expect(JSON.stringify(problem)).not.toContain("not a pdf");
    });

    it.each([
      [
        "multipart/form-data; boundary=x",
        utf8("--x\r\ncontent-disposition: form-data; name=file\r\n\r\n%PDF-1.7\r\n--x--\r\n"),
      ],
      ["application/octet-stream", PDF],
      ["text/plain", PDF],
      ["image/png", PDF],
    ])("415 for a body sent as %s, even if it holds a PDF", async (contentType, bytes) => {
      await start();
      expectProblem(await refused(bytes, { contentType }), 415, "unsupported-media-type");
    });

    it("415 for a JSON body, and for a body with no content type", async () => {
      await start();
      const who = await exporter(app);
      const json = await call(app, {
        method: "POST",
        url: `/v1/titles/${TITLE_ID}/documents?type=invoice`,
        headers: who.headers,
        payload: { file: "%PDF-1.7" },
      });
      expectProblem(json, 415, "unsupported-media-type");
      expectProblem(await refused(PDF, { contentType: null }), 415, "unsupported-media-type");
    });

    it("413 for a file one byte over 10 MiB, as a problem document", async () => {
      await start();
      const tooLarge = new Uint8Array(10 * 1024 * 1024 + 1).fill(0x20);
      tooLarge.set(utf8("%PDF-1.7\n"));
      const problem = expectProblem(await refused(tooLarge), 413, "payload-too-large");
      expect(problem.detail).toBe("The request body is larger than this endpoint accepts.");
    });

    it("400 for a type that is not one of the four documents, or a query it does not know", async () => {
      await start();
      const who = await exporter(app);
      for (const type of ["certificate", "", "INVOICE"])
        expectProblem(await upload(app, who, TITLE_ID, type, PDF), 400, "validation-error");
      const unknown = await call(app, {
        method: "POST",
        url: `/v1/titles/${TITLE_ID}/documents?type=invoice&path=/etc`,
        headers: { ...who.headers, "content-type": "application/pdf" },
        payload: Buffer.from(PDF),
      });
      expectProblem(unknown, 400, "validation-error");
      expectProblem(await upload(app, who, "not-a-title-id", "invoice", PDF), 400, "validation-error");
    });
  });

  describe("who may upload", () => {
    it("nobody without a session: 401, and the body is not read", async () => {
      await start();
      const response = await upload(app, { headers: {} }, TITLE_ID, "invoice", PDF);
      expectProblem(response, 401, "unauthenticated");
    });

    it("no role but the exporter: 403, recorded", async () => {
      await start();
      for (const email of [EMAIL.carrier, EMAIL.importer, EMAIL.admin]) {
        const who = await signIn(app, email);
        expectProblem(await upload(app, who, TITLE_ID, "invoice", PDF), 403, "forbidden");
      }
      const bank = await call(app, {
        method: "POST",
        url: `/v1/titles/${TITLE_ID}/documents?type=invoice`,
        headers: { ...bearer(world.keys["bank-a/bank-node"]), "content-type": "application/pdf" },
        payload: Buffer.from(PDF),
      });
      expectProblem(bank, 403, "forbidden");
      const denials = (await auditRows(world)).filter(
        (row) => row.action === "access.denied" && row.details.permission === "document:upload",
      );
      expect(denials.length).toBeGreaterThanOrEqual(4);
    });

    it("an exporter that does not hold the title gets 404, as for a title that does not exist, and it is recorded", async () => {
      await start();
      const holder = await exporter(app);
      const other = await otherExporter(app);
      const rows = (await documentRows()).length;
      // The other exporter, on the demo exporter's title; the demo exporter, on a title it does not hold.
      const notMine = await upload(app, other, TITLE_ID, "invoice", PDF);
      const notHeld = await upload(app, holder, OTHER_TITLE_ID, "invoice", PDF);
      const noSuch = await upload(app, holder, NO_TITLE_ID, "invoice", PDF);
      const answers = [notMine, notHeld, noSuch].map((response) => {
        const problem = expectProblem(response, 404, "not-found");
        return { title: problem.title, detail: problem.detail, status: problem.status };
      });
      // One and the same answer for all three.
      expect(new Set(answers.map((answer) => JSON.stringify(answer))).size).toBe(1);
      expect((await documentRows()).length).toBe(rows);
      const denials = (await auditRows(world)).filter(
        (row) => row.action === "access.denied" && row.details.reason === "not-holder",
      );
      expect(denials.map((row) => row.target_id).slice(-3)).toEqual([TITLE_ID, OTHER_TITLE_ID, NO_TITLE_ID]);
    });

    it("needs the CSRF token and the web app's origin, like every request that changes something", async () => {
      await start();
      const who = await exporter(app);
      const { "x-csrf-token": _token, ...noToken } = who.headers;
      void _token;
      expectProblem(await upload(app, { headers: noToken }, TITLE_ID, "invoice", PDF), 403, "csrf-failed");
      expectProblem(
        await upload(
          app,
          { headers: { ...who.headers, origin: "https://evil.example" } },
          TITLE_ID,
          "invoice",
          PDF,
        ),
        403,
        "csrf-failed",
      );
      expect(WEB).toBe(who.headers.origin);
    });

    it(`is limited to ${LIMITS.uploadsPerCaller} uploads a minute for one caller, whatever address they come from`, async () => {
      await start();
      const who = await exporter(app);
      const small = utf8("%PDF-1.7\n% one of many\n");
      for (let count = 0; count < LIMITS.uploadsPerCaller; count++)
        expect((await upload(app, who, TITLE_ID, "invoice", small)).statusCode, `upload ${count + 1}`).toBe(
          201,
        );
      const over = await upload(app, who, TITLE_ID, "invoice", small);
      expectProblem(over, 429, "rate-limited");
      expect(Number(over.headers["retry-after"])).toBeGreaterThan(0);
      // Another caller is not held up by it.
      const other = await otherExporter(app);
      expectProblem(await upload(app, other, TITLE_ID, "invoice", small), 404, "not-found");
    });
  });

  describe("when storage is not there", () => {
    it("503 without a document key, and nothing is written in the clear", async () => {
      await start({ env: { DOCUMENT_ENCRYPTION_KEY: "" } });
      const who = await exporter(app);
      const files = filesUnder(world.folder).length;
      const response = await upload(app, who, TITLE_ID, "invoice", PDF);
      const problem = expectProblem(response, 503, "dependency-unavailable");
      expect(problem.detail).toBe("Document storage is not configured.");
      expect(filesUnder(world.folder).length).toBe(files);
    });

    it("503 without a folder for the files", async () => {
      await start({ noFiles: true });
      const who = await exporter(app);
      expectProblem(await upload(app, who, TITLE_ID, "invoice", PDF), 503, "dependency-unavailable");
    });

    it("a file whose row cannot be written is removed again, and the caller gets a 500 with no detail of it", async () => {
      const files = directoryDocumentFiles(world.folder);
      const written: string[] = [];
      const removed: string[] = [];
      await start({
        deps: {
          documentFiles: {
            write: async (key, sealed) => {
              written.push(key);
              await files.write(key, sealed);
              // The title goes away between the check and the insert: the row is then refused.
              await world.database.admin.query("update titles set title_id = $2 where title_id = $1", [
                OTHER_TITLE_ID,
                OTHER_TITLE_ID,
              ]);
              await world.database.admin.query(
                "alter table documents add constraint test_refuse_all check (false) not valid",
              );
            },
            read: (key) => files.read(key),
            remove: async (key) => {
              removed.push(key);
              await files.remove(key);
            },
          },
        },
      });
      try {
        const who = await exporter(app);
        const before = filesUnder(world.folder).length;
        const response = await upload(app, who, TITLE_ID, "invoice", PDF);
        expectProblem(response, 500, "internal-error");
        expect(response.body).not.toContain("test_refuse_all");
        expect(written).toHaveLength(1);
        expect(removed).toEqual(written);
        expect(filesUnder(world.folder).length).toBe(before);
      } finally {
        await world.database.admin.query("alter table documents drop constraint test_refuse_all");
      }
    });
  });
});

describe("the name kept beside a document", () => {
  it("is the given name without control characters or path separators, or the type's own name", () => {
    expect(storedFilename("invoice 0042.pdf", "invoice")).toBe("invoice 0042.pdf");
    expect(storedFilename(undefined, "lc_terms")).toBe("lc_terms.pdf");
    expect(storedFilename("", "invoice")).toBe("invoice.pdf");
    expect(storedFilename("   ", "invoice")).toBe("invoice.pdf");
    expect(storedFilename("..", "packing_list")).toBe("packing_list.pdf");
    expect(storedFilename("a/b\\c.pdf", "invoice")).toBe("a b c.pdf");
    expect(storedFilename("line\nbreak\u0000.pdf", "invoice")).toBe("line break .pdf");
    expect(storedFilename("x".repeat(500), "invoice")).toHaveLength(200);
    expect(storedFilename("Rechnung – Tee.pdf", "invoice")).toBe("Rechnung – Tee.pdf");
  });
});
