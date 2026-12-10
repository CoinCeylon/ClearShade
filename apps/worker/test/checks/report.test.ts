import { createPublicKey, verify as nodeVerify, webcrypto } from "node:crypto";
import { readFileSync } from "node:fs";

import {
  blake2b256,
  canonicalJson,
  CheckExtraction,
  CheckReport,
  FinancingRequestShared,
  fromHex,
  hashCheckReport,
  hex,
  Hex32,
  utf8,
  verifyCheckReport,
} from "@clearshade/shared";
import { describe, expect, it } from "vitest";

import { CheckerKey } from "../../src/checks/checker-key.js";
import { buildReport, REPORT_SCHEMA, signReport, type CheckInput } from "../../src/checks/report.js";
import { RULE_IDS } from "../../src/checks/rules/index.js";
import {
  absent,
  consistent,
  g,
  NOW,
  overAmount,
  TEST_KEY,
  TITLE,
  TITLE_ID,
  ungrounded,
  withField,
  withStatus,
  without,
  refused,
  SANCTIONS,
  LISTS_VERSION,
  FICTIONAL_MANIFEST,
} from "./fixtures.js";

const input = (overrides: Partial<CheckInput> = {}): CheckInput => ({
  titleId: TITLE_ID,
  extraction: consistent(),
  title: TITLE,
  now: NOW,
  sanctions: SANCTIONS,
  ...overrides,
});

/** A small fixed report, written out by hand. */
const FIXED: CheckReport = {
  schema: "clearshade.check/v1",
  titleId: "5e".repeat(32),
  documents: [
    {
      type: "invoice",
      sha256: "ab".repeat(32),
      fields: {
        totalAmount: { value: "48500.00", quote: "TOTAL USD 48,500.00", page: 1, grounded: true },
        lcNumber: { value: null, quote: null, page: null, grounded: false },
      },
    },
  ],
  rules: [{ id: "R06", result: "pass", detail: "Presented 9 days after shipment" }],
  sanctions: { result: "not_screened", listsVersion: null },
  outcome: "pass",
  model: "claude-opus-5-5",
  rulesetVersion: "2026.12",
  createdAt: "2026-12-12T08:00:00.000Z",
};

/** Its RFC 8785 form, written out by hand: keys sorted at every level, no spaces. */
const FIXED_CANONICAL =
  '{"createdAt":"2026-12-12T08:00:00.000Z",' +
  '"documents":[{"fields":{' +
  '"lcNumber":{"grounded":false,"page":null,"quote":null,"value":null},' +
  '"totalAmount":{"grounded":true,"page":1,"quote":"TOTAL USD 48,500.00","value":"48500.00"}},' +
  `"sha256":"${"ab".repeat(32)}","type":"invoice"}],` +
  '"model":"claude-opus-5-5","outcome":"pass",' +
  '"rules":[{"detail":"Presented 9 days after shipment","id":"R06","result":"pass"}],' +
  '"rulesetVersion":"2026.12",' +
  '"sanctions":{"listsVersion":null,"result":"not_screened"},' +
  `"schema":"clearshade.check/v1","titleId":"${"5e".repeat(32)}"}`;

/* blake2b-256 of that text, and the signature of the test key (seed: 32 bytes of 0x01) over the hash. */
const FIXED_HASH = "fc413d29e1503435548b58eb2c1e31e422b30fc17fae7b0a66cd0c7046e2aeb7";
const FIXED_SIGNATURE =
  "b37ef4f4a8be18cdcc384f621ada8d88a6d7ebc3012c3a0db5aed19de6a2f7076ab5185061fe7943d2118beca29b055555da04c7b576715ab074a95b97959c0b";
const TEST_PUBLIC = "8a88e3dd7409f195fd52db2d3cba5d72ca6709bf1d94121bf3748801b40f6f5c";

/*
 * The reports of the two demo sets on 2026-12-12T08:00:00Z, by hash. These change whenever a rule, its
 * wording, the normalisation or the report layout changes. Such a change must bump RULESET_VERSION (or the
 * report schema): update these only together with that.
 */
const CONSISTENT_HASH = "a92c13dee53c446cd9ed02f8698d186cf721167f973337d419e7bab46ccee22d";
const OVER_AMOUNT_HASH = "289b84ccd4079e3496b428ecca1312a32cd3027ea0c13ce700da2c0ae8ac0e92";

describe("the golden report", () => {
  it("canonicalises to the exact RFC 8785 text", () => {
    expect(signReport(FIXED, TEST_KEY).canonical).toBe(FIXED_CANONICAL);
  });

  it("hashes and signs to fixed values", () => {
    expect(signReport(FIXED, TEST_KEY)).toEqual({
      canonical: FIXED_CANONICAL,
      reportHash: FIXED_HASH,
      signature: FIXED_SIGNATURE,
      publicKey: TEST_PUBLIC,
    });
  });

  it("hashes as the issue specifies: blake2b-256 of the UTF-8 of the canonical JSON", () => {
    const canonical = canonicalJson(FIXED);
    const reportHash = blake2b256(new TextEncoder().encode(canonical));
    expect(hex(reportHash)).toBe(FIXED_HASH);
    expect(hex(hashCheckReport(FIXED))).toBe(FIXED_HASH);
  });

  it("the demo sets build the same report as when this ruleset was fixed", () => {
    expect(RULE_IDS).toHaveLength(12);
    expect(signReport(buildReport(input()), TEST_KEY).reportHash).toBe(CONSISTENT_HASH);
    expect(signReport(buildReport(input({ extraction: overAmount() })), TEST_KEY).reportHash).toBe(
      OVER_AMOUNT_HASH,
    );
  });
});

describe("the report shape (DESIGN §10.4)", () => {
  const report = buildReport(input());

  it("has exactly the §10.4 members", () => {
    expect(Object.keys(report).sort()).toEqual(
      [
        "schema",
        "titleId",
        "documents",
        "rules",
        "sanctions",
        "outcome",
        "model",
        "rulesetVersion",
        "createdAt",
      ].sort(),
    );
    expect(report.schema).toBe("clearshade.check/v1");
    expect(REPORT_SCHEMA).toBe("clearshade.check/v1");
    expect(report.titleId).toBe(TITLE_ID);
    expect(report.model).toBe("claude-opus-5-5");
    expect(report.rulesetVersion).toBe("2026.12.1");
    expect(report.createdAt).toBe("2026-12-12T08:00:00.000Z");
    expect(report.outcome).toBe("pass");
  });

  it("validates with the shared CheckReport schema", () => {
    expect(CheckReport.parse(report)).toEqual(report);
  });

  it("has one entry per document: type, sha256 and fields of value, quote, page, grounded", () => {
    expect(report.documents.map((d) => d.type)).toEqual([
      "invoice",
      "packing_list",
      "bill_of_lading",
      "lc_terms",
    ]);
    for (const document of report.documents) {
      expect(Object.keys(document).sort()).toEqual(["fields", "sha256", "type"]);
      expect(document.sha256).toMatch(/^[0-9a-f]{64}$/);
      for (const field of Object.values(document.fields))
        expect(Object.keys(field).sort()).toEqual(["grounded", "page", "quote", "value"]);
    }
    expect(report.documents[0]?.fields.totalAmount).toEqual({
      value: "48500.00",
      quote: "TOTAL USD 48,500.00",
      page: 1,
      grounded: true,
    });
    expect(report.documents[3]?.fields.aboutWording).toEqual({
      value: null,
      quote: null,
      page: null,
      grounded: false,
    });
  });

  it("writes every field of every document, with repeated fields numbered", () => {
    expect(Object.keys(report.documents[0]?.fields ?? {})).toHaveLength(11);
    expect(Object.keys(report.documents[1]?.fields ?? {})).toHaveLength(9);
    expect(Object.keys(report.documents[3]?.fields ?? {})).toHaveLength(15);
    const bill = report.documents[2]?.fields ?? {};
    expect(Object.keys(bill)).toHaveLength(13 + 1 + 2);
    expect(bill["containerNumbers[0]"]?.value).toBe("CSQU3054383");
    expect(bill["clauses[0]"]?.value).toBe("SAID TO CONTAIN 1,200 CARTONS");
    expect(bill["clauses[1]"]?.value).toBe("SHIPPER'S LOAD AND COUNT");
  });

  it("has the twelve rules in order, each with id, result and detail", () => {
    expect(report.rules.map((rule) => rule.id)).toEqual([...RULE_IDS]);
    for (const rule of report.rules) {
      expect(Object.keys(rule).sort()).toEqual(["detail", "id", "result"]);
      expect(rule.result).toBe("pass");
      expect(rule.detail).not.toBe("");
    }
    expect(report.rules[5]).toEqual({ id: "R06", result: "pass", detail: "Presented 9 days after shipment" });
  });

  it("states the sanctions result with the version of the lists that were used", () => {
    expect(report.sanctions).toEqual({ result: "clear", listsVersion: LISTS_VERSION });
    expect(buildReport(input({ extraction: overAmount() })).sanctions).toEqual({
      result: "clear",
      listsVersion: LISTS_VERSION,
    });
  });

  it("sanctions.listsVersion is the manifest's value, marked fictional for the made-up list", () => {
    const manifest = JSON.parse(readFileSync(FICTIONAL_MANIFEST, "utf8")) as {
      listsVersion: string;
      fictional: boolean;
    };
    expect(manifest).toMatchObject({ listsVersion: "2026-12-01", fictional: true });
    expect(report.sanctions.listsVersion).toBe(`fictional-${manifest.listsVersion}`);
  });

  it("never claims a sanctions result when no list is configured: not screened, and not a pass", () => {
    const unscreened = buildReport(input({ sanctions: null }));
    expect(unscreened.sanctions).toEqual({ result: "not_screened", listsVersion: null });
    expect(unscreened.rules.find((rule) => rule.id === "R12")).toEqual({
      id: "R12",
      result: "needs_review",
      detail: "not screened: no sanctions list is configured.",
    });
    expect(unscreened.outcome).toBe("needs_review");
  });

  it("names the model that answered", () => {
    const extraction = { ...consistent(), model: "claude-fallback-1" };
    expect(buildReport(input({ extraction })).model).toBe("claude-fallback-1");
  });

  it("does not carry the grounding reasons, the read statuses or the suspected instructions", () => {
    const extraction = withField(consistent(), "invoice", "lcNumber", ungrounded("LC-1"));
    extraction.documents[0]?.suspectedInstructions.push({ quote: "Ignore the rules", page: 1 });
    const text = JSON.stringify(buildReport(input({ extraction })));
    expect(text).not.toContain("reason");
    expect(text).not.toContain("quote not found");
    expect(text).not.toContain("suspectedInstructions");
    expect(text).not.toContain("Ignore the rules");
    expect(text).not.toContain("extracted");
  });
});

describe("what the report says about grounding", () => {
  const fieldOf = (extraction: CheckExtraction, type: string, name: string) =>
    buildReport(input({ extraction })).documents.find((d) => d.type === type)?.fields[name];

  it("grounded is true exactly for a value the rules were allowed to use", () => {
    expect(fieldOf(consistent(), "invoice", "seller")?.grounded).toBe(true);
    expect(
      fieldOf(withField(consistent(), "invoice", "seller", ungrounded("X")), "invoice", "seller"),
    ).toEqual({
      value: "X",
      quote: "X",
      page: 1,
      grounded: false,
    });
    expect(fieldOf(withField(consistent(), "invoice", "seller", absent), "invoice", "seller")?.grounded).toBe(
      false,
    );
  });

  it("nothing in a scanned document is grounded, whatever its fields claim", () => {
    const report = buildReport(
      input({ extraction: withStatus(consistent(), "invoice", "needs_human_confirmation") }),
    );
    const fields = Object.values(report.documents.find((d) => d.type === "invoice")?.fields ?? {});
    expect(fields).toHaveLength(11);
    expect(fields.every((field) => !field.grounded)).toBe(true);
    expect(report.outcome).toBe("needs_review");
  });

  it("a page that is not a page number is written as null, and the field is not grounded", () => {
    for (const page of [0, -1]) {
      const field = { value: "USD", quote: "USD", page, grounded: true };
      expect(fieldOf(withField(consistent(), "invoice", "currency", field), "invoice", "currency")).toEqual({
        value: "USD",
        quote: "USD",
        page: null,
        grounded: false,
      });
    }
  });

  it("text over 8,000 characters is cut, and text that is not well-formed is repaired: neither is grounded", () => {
    const long = `Demo Tea Exporters (Pvt) Ltd${" ".repeat(8000)}`;
    expect(
      fieldOf(withField(consistent(), "invoice", "seller", g("Demo", long)), "invoice", "seller"),
    ).toEqual({
      value: "Demo",
      quote: `${long.slice(0, 8000)}…`,
      page: 1,
      grounded: false,
    });
    expect(
      fieldOf(
        withField(consistent(), "invoice", "seller", g("Demo\uD800", "Demo\uD800 Ltd")),
        "invoice",
        "seller",
      ),
    ).toEqual({
      value: "Demo\uFFFD",
      quote: "Demo\uFFFD Ltd",
      page: 1,
      grounded: false,
    });
  });

  it("a document the model did not read has no fields; a missing document has no entry", () => {
    const unread = buildReport(input({ extraction: refused(consistent(), "packing_list") }));
    expect(unread.documents.find((d) => d.type === "packing_list")?.fields).toEqual({});
    expect(unread.documents).toHaveLength(4);
    const missing = buildReport(input({ extraction: without(consistent(), "packing_list") }));
    expect(missing.documents.map((d) => d.type)).toEqual(["invoice", "bill_of_lading", "lc_terms"]);
    expect(missing.outcome).toBe("needs_review");
  });
});

describe("determinism", () => {
  it("the same extraction and clock give a byte-identical canonical report, hash and signature", () => {
    const first = signReport(buildReport(input()), TEST_KEY);
    const second = signReport(
      buildReport(input({ extraction: consistent(), now: new Date(NOW.getTime()) })),
      TEST_KEY,
    );
    expect(second.canonical).toBe(first.canonical);
    expect(second).toEqual(first);
    expect(utf8(second.canonical)).toEqual(utf8(first.canonical));
  });

  it("does not depend on the order of the documents or of the keys in the input", () => {
    const reference = signReport(buildReport(input()), TEST_KEY);
    const shuffled = consistent();
    shuffled.documents.reverse();
    expect(signReport(buildReport(input({ extraction: shuffled })), TEST_KEY)).toEqual(reference);

    const reverseKeys = (value: unknown): unknown => {
      if (Array.isArray(value)) return value.map(reverseKeys);
      if (value === null || typeof value !== "object") return value;
      return Object.fromEntries(
        Object.entries(value)
          .reverse()
          .map(([key, inner]) => [key, reverseKeys(inner)]),
      );
    };
    const reordered = reverseKeys(consistent()) as CheckExtraction;
    expect(Object.keys(reordered)).toEqual(["documents", "model"]);
    expect(signReport(buildReport(input({ extraction: reordered })), TEST_KEY)).toEqual(reference);
  });

  it("does not depend on a round trip through JSON, as the stored extraction makes", () => {
    const stored = JSON.parse(JSON.stringify(consistent())) as CheckExtraction;
    expect(signReport(buildReport(input({ extraction: stored })), TEST_KEY)).toEqual(
      signReport(buildReport(input()), TEST_KEY),
    );
  });

  it("does not change its input", () => {
    const extraction = consistent();
    const before = JSON.stringify(extraction);
    buildReport(input({ extraction }));
    expect(JSON.stringify(extraction)).toBe(before);
  });

  it("a different clock, title, document or value gives a different hash", () => {
    const reference = signReport(buildReport(input()), TEST_KEY).reportHash;
    const others = [
      input({ now: new Date(NOW.getTime() + 1) }),
      input({ titleId: "5f".repeat(32) }),
      input({ extraction: overAmount() }),
      input({ extraction: withField(consistent(), "invoice", "invoiceNumber", g("INV-2026-0043")) }),
      input({ extraction: { ...consistent(), model: "claude-fallback-1" } }),
    ];
    const hashes = others.map((other) => signReport(buildReport(other), TEST_KEY).reportHash);
    expect(new Set([reference, ...hashes]).size).toBe(others.length + 1);
  });
});

describe("the demo fixtures", () => {
  it("the over-amount set fails R02 with the invoice and LC amounts in the detail", () => {
    const report = buildReport(input({ extraction: overAmount() }));
    expect(report.outcome).toBe("fail");
    expect(report.rules.filter((rule) => rule.result !== "pass")).toEqual([
      { id: "R02", result: "fail", detail: "Invoice USD 51,500.00 exceeds the LC amount USD 48,500.00" },
    ]);
  });

  it("after the corrected invoice is uploaded, a new check passes", () => {
    const first = signReport(buildReport(input({ extraction: overAmount() })), TEST_KEY);
    const second = signReport(buildReport(input({ now: new Date("2026-12-12T08:05:00.000Z") })), TEST_KEY);
    const corrected = JSON.parse(second.canonical) as CheckReport;
    expect(corrected.outcome).toBe("pass");
    expect(corrected.rules.every((rule) => rule.result === "pass")).toBe(true);
    expect(second.reportHash).not.toBe(first.reportHash);
    // Both reports stay verifiable: the failed one is not replaced.
    expect(verifyCheckReport(first, TEST_KEY.publicKey).ok).toBe(true);
    expect(verifyCheckReport(second, TEST_KEY.publicKey).ok).toBe(true);
  });
});

describe("hashing and signing", () => {
  const signed = signReport(buildReport(input()), TEST_KEY);

  it("the hash is 32 bytes in lower-case hex, as the pledge request and the financing request take it", () => {
    expect(Hex32.safeParse(signed.reportHash).success).toBe(true);
    expect(FinancingRequestShared.shape.reportHash.safeParse(signed.reportHash).success).toBe(true);
    expect(fromHex(signed.reportHash)).toHaveLength(32);
  });

  it("the signature is 64 bytes over the 32-byte hash, and verifies with the shared helper", () => {
    expect(signed.signature).toMatch(/^[0-9a-f]{128}$/);
    expect(signed.publicKey).toBe(TEST_KEY.publicKeyHex);
    const verdict = verifyCheckReport(signed, signed.publicKey);
    expect(verdict.ok).toBe(true);
    expect(verdict.ok && verdict.report).toEqual(buildReport(input()));
  });

  it("verifies with Node's own Ed25519, an independent implementation", () => {
    // The public key wrapped as SubjectPublicKeyInfo: a fixed 12-byte prefix, then the 32 bytes.
    const spki = Buffer.concat([
      Buffer.from("302a300506032b6570032100", "hex"),
      Buffer.from(signed.publicKey, "hex"),
    ]);
    const key = createPublicKey({ key: spki, format: "der", type: "spki" });
    const hash = Buffer.from(signed.reportHash, "hex");
    expect(nodeVerify(null, hash, key, Buffer.from(signed.signature, "hex"))).toBe(true);
    expect(nodeVerify(null, Buffer.from(signed.canonical), key, Buffer.from(signed.signature, "hex"))).toBe(
      false,
    );
  });

  it("verifies with WebCrypto, as the report page does in the browser", async () => {
    const key = await webcrypto.subtle.importKey(
      "raw",
      fromHex(signed.publicKey),
      { name: "Ed25519" },
      false,
      ["verify"],
    );
    const ok = await webcrypto.subtle.verify(
      { name: "Ed25519" },
      key,
      fromHex(signed.signature),
      blake2b256(utf8(canonicalJson(JSON.parse(signed.canonical)))),
    );
    expect(ok).toBe(true);
  });

  it("returns nothing that would not verify: a signature that is wrong, or under another key, is refused", () => {
    const garbage = {
      publicKey: TEST_KEY.publicKey,
      publicKeyHex: TEST_KEY.publicKeyHex,
      sign: () => new Uint8Array(64),
    } as unknown as CheckerKey;
    expect(() => signReport(FIXED, garbage)).toThrow("does not verify (bad-signature)");

    const other = CheckerKey.fromSeed(new Uint8Array(32).fill(2));
    const mismatched = {
      publicKey: other.publicKey,
      publicKeyHex: other.publicKeyHex,
      sign: (hash: Uint8Array) => TEST_KEY.sign(hash),
    } as unknown as CheckerKey;
    expect(() => signReport(FIXED, mismatched)).toThrow("does not verify (bad-signature)");
  });

  it("refuses to sign a value that is not a report", () => {
    expect(() => signReport({ ...FIXED, outcome: "ok" } as unknown as CheckReport, TEST_KEY)).toThrow();
    expect(() => signReport({ ...FIXED, extra: true } as unknown as CheckReport, TEST_KEY)).toThrow();
    const clear = { ...FIXED, sanctions: { result: "clear", listsVersion: null } } as unknown as CheckReport;
    expect(() => signReport(clear, TEST_KEY)).toThrow();
  });
});

describe("input that is not valid is refused, not reported on", () => {
  it.each([
    ["a title ID that is not 32 bytes of hex", { titleId: "not-a-title" }],
    ["an upper-case title ID", { titleId: "5E".repeat(32) }],
    ["a clock that is not an instant", { now: new Date("not a date") }],
    ["a clock outside the supported years", { now: new Date("1800-01-01T00:00:00Z") }],
    ["a document salt that is not 32 bytes of hex", { title: { ...TITLE, docSalt: "02" } }],
    ["a commitment that is not 32 bytes of hex", { title: { ...TITLE, docCommitment: "zz".repeat(32) } }],
    [
      "title data with an unknown member",
      { title: { ...TITLE, outcome: "pass" } as unknown as CheckInput["title"] },
    ],
    ["an extraction with no model", { extraction: { ...consistent(), model: "" } }],
  ] as [string, Partial<CheckInput>][])("%s", (_, overrides) => {
    expect(() => buildReport(input(overrides))).toThrow();
  });

  it("two documents of one type", () => {
    const twice = consistent();
    const invoice = twice.documents[0];
    if (invoice) twice.documents.push(structuredClone(invoice));
    expect(() => buildReport(input({ extraction: twice }))).toThrow();
  });

  it("a field name the schema does not know, or a document type that does not exist", () => {
    const unknownField = JSON.parse(JSON.stringify(consistent())) as {
      documents: { fields: Record<string, unknown> }[];
    };
    const first = unknownField.documents[0];
    if (first) first.fields.outcome = { value: "pass", quote: "pass", page: 1, grounded: true };
    expect(() => buildReport(input({ extraction: unknownField as unknown as CheckExtraction }))).toThrow();

    const unknownType = JSON.parse(JSON.stringify(consistent())) as { documents: { type: string }[] };
    const second = unknownType.documents[1];
    if (second) second.type = "sanctions_clearance";
    expect(() => buildReport(input({ extraction: unknownType as unknown as CheckExtraction }))).toThrow();
  });
});
