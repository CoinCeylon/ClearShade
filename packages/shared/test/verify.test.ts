import { ed25519 } from "@noble/curves/ed25519.js";
import { describe, expect, it } from "vitest";

import {
  blake2b256,
  canonicalCheckReport,
  canonicalJson,
  CheckReport,
  fromHex,
  hashCheckReport,
  hex,
  utf8,
  verifyCheckReport,
  type SignedCheckReport,
} from "../src/index.js";

/* Test keys, derived here from constants: 32 bytes of 0x01 signs, 32 bytes of 0x02 is the wrong key. */
const SEED = new Uint8Array(32).fill(1);
const PUBLIC = ed25519.getPublicKey(SEED);
const OTHER_PUBLIC = ed25519.getPublicKey(new Uint8Array(32).fill(2));

const REPORT: CheckReport = {
  schema: "clearshade.check/v1",
  titleId: "5e".repeat(32),
  documents: [
    {
      type: "invoice",
      sha256: "ab".repeat(32),
      fields: {
        totalAmount: { value: "48500.00", quote: "TOTAL USD 48,500.00", page: 1, grounded: true },
        seller: {
          value: "Demo Tea Exporters (Pvt) Ltd",
          quote: "Seller: Demo Tea Exporters (Pvt) Ltd",
          page: 1,
          grounded: true,
        },
        lcNumber: { value: null, quote: null, page: null, grounded: false },
      },
    },
  ],
  rules: [
    { id: "R02", result: "pass", detail: "Invoice USD 48,500.00 is within the LC amount USD 48,500.00" },
    { id: "R06", result: "pass", detail: "Presented 9 days after shipment" },
  ],
  sanctions: { result: "not_screened", listsVersion: null },
  outcome: "pass",
  model: "claude-opus-5-5",
  rulesetVersion: "2026.12",
  createdAt: "2026-12-12T08:00:00.000Z",
};

function sign(report: unknown, seed: Uint8Array = SEED): SignedCheckReport {
  const canonical = canonicalJson(report);
  const hash = blake2b256(utf8(canonical));
  return { canonical, reportHash: hex(hash), signature: hex(ed25519.sign(hash, seed)) };
}

const SIGNED = sign(REPORT);

/** Another character for this position: a different hex digit, or a different printable character. */
const other = (ch: string) => (ch === "0" ? "1" : /[0-9a-f]/.test(ch) ? "0" : ch === "x" ? "y" : "x");
const replaceAt = (text: string, index: number, ch: string) =>
  text.slice(0, index) + ch + text.slice(index + 1);

describe("verifyCheckReport: a valid report", () => {
  it("is accepted, and the parsed report is returned", () => {
    expect(verifyCheckReport(SIGNED, PUBLIC)).toEqual({ ok: true, report: REPORT });
  });

  it("is accepted with the public key as lower-case hex", () => {
    expect(verifyCheckReport(SIGNED, hex(PUBLIC)).ok).toBe(true);
  });

  it("hashes as hashCheckReport does, and canonicalises as canonicalCheckReport does", () => {
    expect(SIGNED.reportHash).toBe(hex(hashCheckReport(REPORT)));
    expect(SIGNED.canonical).toBe(canonicalCheckReport(REPORT));
    expect(hashCheckReport(REPORT)).toHaveLength(32);
  });

  it("does not depend on the key order of the report that was signed", () => {
    const reversed = Object.fromEntries(Object.entries(REPORT).reverse()) as CheckReport;
    expect(sign(reversed)).toEqual(SIGNED);
    expect(hex(hashCheckReport(reversed))).toBe(SIGNED.reportHash);
  });

  it("accepts a report signed under an older ruleset: verification reads the report, not the rules", () => {
    const old = sign({
      ...REPORT,
      rulesetVersion: "2026.11",
      rules: [{ id: "R01", result: "pass", detail: "" }],
    });
    expect(verifyCheckReport(old, PUBLIC).ok).toBe(true);
  });
});

describe("verifyCheckReport: any one-byte change is refused", () => {
  it("to the report: every position of the canonical text", () => {
    const accepted: number[] = [];
    for (let index = 0; index < SIGNED.canonical.length; index++) {
      const changed = replaceAt(SIGNED.canonical, index, other(SIGNED.canonical.charAt(index)));
      expect(changed).not.toBe(SIGNED.canonical);
      if (verifyCheckReport({ ...SIGNED, canonical: changed }, PUBLIC).ok) accepted.push(index);
    }
    expect(accepted).toEqual([]);
    expect(SIGNED.canonical.length).toBeGreaterThan(600);
  });

  it("to the report: a byte removed or added anywhere", () => {
    const accepted: string[] = [];
    for (let index = 0; index <= SIGNED.canonical.length; index++) {
      const removed = SIGNED.canonical.slice(0, index) + SIGNED.canonical.slice(index + 1);
      if (removed !== SIGNED.canonical && verifyCheckReport({ ...SIGNED, canonical: removed }, PUBLIC).ok)
        accepted.push(`removed at ${index}`);
      for (const added of [" ", "0", "\n"]) {
        const longer = SIGNED.canonical.slice(0, index) + added + SIGNED.canonical.slice(index);
        if (verifyCheckReport({ ...SIGNED, canonical: longer }, PUBLIC).ok)
          accepted.push(`added at ${index}`);
      }
    }
    expect(accepted).toEqual([]);
  });

  it("to the hash: every hex digit", () => {
    for (let index = 0; index < SIGNED.reportHash.length; index++) {
      const reportHash = replaceAt(SIGNED.reportHash, index, other(SIGNED.reportHash.charAt(index)));
      expect(verifyCheckReport({ ...SIGNED, reportHash }, PUBLIC), String(index)).toEqual({
        ok: false,
        reason: "hash-mismatch",
      });
    }
  });

  it("to the signature: every hex digit", () => {
    for (let index = 0; index < SIGNED.signature.length; index++) {
      const signature = replaceAt(SIGNED.signature, index, other(SIGNED.signature.charAt(index)));
      expect(verifyCheckReport({ ...SIGNED, signature }, PUBLIC), String(index)).toEqual({
        ok: false,
        reason: "bad-signature",
      });
    }
  });

  it("to the public key: every bit of its first and last bytes", () => {
    for (const byte of [0, 31])
      for (let bit = 0; bit < 8; bit++) {
        const key = Uint8Array.from(PUBLIC);
        key[byte] = (key[byte] ?? 0) ^ (1 << bit);
        expect(verifyCheckReport(SIGNED, key).ok, `${byte}:${bit}`).toBe(false);
      }
  });

  it("the case of a hex digit counts: upper-case hash, signature or key is refused", () => {
    expect(verifyCheckReport({ ...SIGNED, reportHash: SIGNED.reportHash.toUpperCase() }, PUBLIC)).toEqual({
      ok: false,
      reason: "hash-mismatch",
    });
    expect(verifyCheckReport({ ...SIGNED, signature: SIGNED.signature.toUpperCase() }, PUBLIC)).toEqual({
      ok: false,
      reason: "bad-signature",
    });
    expect(verifyCheckReport(SIGNED, hex(PUBLIC).toUpperCase())).toEqual({
      ok: false,
      reason: "bad-public-key",
    });
  });
});

describe("verifyCheckReport: tampering that keeps the JSON valid", () => {
  const tampered = (change: (report: CheckReport) => void): SignedCheckReport => {
    const report = structuredClone(REPORT);
    change(report);
    return { ...SIGNED, canonical: canonicalJson(report) };
  };

  const changes: [string, (report: CheckReport) => void][] = [
    ["the outcome", (r) => (r.outcome = "fail")],
    ["a rule result", (r) => r.rules.forEach((rule) => (rule.result = "fail"))],
    ["a rule detail", (r) => r.rules.forEach((rule) => (rule.detail += "."))],
    ["a rule removed", (r) => r.rules.pop()],
    ["a document hash", (r) => r.documents.forEach((document) => (document.sha256 = "ac".repeat(32)))],
    [
      "a grounded flag",
      (r) =>
        r.documents.forEach((document) => Object.values(document.fields).forEach((f) => (f.grounded = true))),
    ],
    ["the title", (r) => (r.titleId = "5f".repeat(32))],
    ["the model", (r) => (r.model = "another-model")],
    ["the ruleset version", (r) => (r.rulesetVersion = "2026.13")],
    ["the time", (r) => (r.createdAt = "2026-12-12T08:00:00.001Z")],
    ["the sanctions result", (r) => (r.sanctions = { result: "clear", listsVersion: "2026-12-01" })],
  ];

  it.each(changes)("a changed report with the old hash and signature is refused: %s", (_, change) => {
    expect(verifyCheckReport(tampered(change), PUBLIC)).toEqual({ ok: false, reason: "hash-mismatch" });
  });

  it("a changed report with a matching new hash is refused on the signature", () => {
    const report = { ...REPORT, outcome: "fail" };
    const canonical = canonicalJson(report);
    const forged = { ...SIGNED, canonical, reportHash: hex(blake2b256(utf8(canonical))) };
    expect(verifyCheckReport(forged, PUBLIC)).toEqual({ ok: false, reason: "bad-signature" });
  });

  it("the same report in another layout is not the signed text", () => {
    const pretty = JSON.stringify(JSON.parse(SIGNED.canonical), null, 2);
    const unsorted = JSON.stringify(REPORT);
    expect(JSON.parse(pretty)).toEqual(JSON.parse(SIGNED.canonical));
    for (const canonical of [
      pretty,
      unsorted,
      `${SIGNED.canonical}\n`,
      ` ${SIGNED.canonical}`,
      `\uFEFF${SIGNED.canonical}`,
    ]) {
      const result = verifyCheckReport({ ...SIGNED, canonical }, PUBLIC);
      expect(result.ok).toBe(false);
    }
    expect(verifyCheckReport({ ...SIGNED, canonical: unsorted }, PUBLIC)).toEqual({
      ok: false,
      reason: "not-canonical",
    });
    // Even when the hash and signature are made for that other layout.
    const hash = blake2b256(utf8(pretty));
    const resigned = { canonical: pretty, reportHash: hex(hash), signature: hex(ed25519.sign(hash, SEED)) };
    expect(verifyCheckReport(resigned, PUBLIC)).toEqual({ ok: false, reason: "not-canonical" });
  });

  it("a repeated key, a number in another notation or an escaped character is not the signed text", () => {
    const repeated = SIGNED.canonical.replace('"outcome":"pass"', '"outcome":"fail","outcome":"pass"');
    const notation = SIGNED.canonical.replace('"page":1,', '"page":1.0,');
    const escaped = SIGNED.canonical.replace('"outcome":"pass"', '"outcome":"p\\u0061ss"');
    for (const canonical of [repeated, notation, escaped]) {
      expect(canonical).not.toBe(SIGNED.canonical);
      expect(verifyCheckReport({ ...SIGNED, canonical }, PUBLIC)).toEqual({
        ok: false,
        reason: "not-canonical",
      });
    }
  });
});

describe("verifyCheckReport: the wrong key", () => {
  it("refuses a report signed by another key", () => {
    expect(verifyCheckReport(SIGNED, OTHER_PUBLIC)).toEqual({ ok: false, reason: "bad-signature" });
    expect(verifyCheckReport(sign(REPORT, new Uint8Array(32).fill(2)), PUBLIC)).toEqual({
      ok: false,
      reason: "bad-signature",
    });
  });

  it("refuses a signature over the text instead of over its hash", () => {
    const signature = hex(ed25519.sign(utf8(SIGNED.canonical), SEED));
    expect(verifyCheckReport({ ...SIGNED, signature }, PUBLIC)).toEqual({
      ok: false,
      reason: "bad-signature",
    });
  });

  it("refuses a signature made for another report", () => {
    const otherReport = sign({ ...REPORT, outcome: "needs_review" });
    expect(verifyCheckReport({ ...SIGNED, signature: otherReport.signature }, PUBLIC)).toEqual({
      ok: false,
      reason: "bad-signature",
    });
  });

  it.each([
    ["31 bytes", new Uint8Array(31)],
    ["33 bytes", new Uint8Array(33)],
    ["an empty key", new Uint8Array(0)],
    ["hex of the wrong length", "ab".repeat(31)],
    ["text that is not hex", "z".repeat(64)],
    ["nothing", undefined as unknown as string],
    ["a number", 7 as unknown as string],
  ])("refuses a public key that is %s", (_, key) => {
    expect(verifyCheckReport(SIGNED, key)).toEqual({ ok: false, reason: "bad-public-key" });
  });

  it("refuses keys that are not on the curve or are of small order, without throwing", () => {
    for (const key of [
      new Uint8Array(32),
      new Uint8Array(32).fill(0xff),
      Uint8Array.from([1, ...new Uint8Array(31)]),
    ])
      expect(verifyCheckReport(SIGNED, key)).toEqual({ ok: false, reason: "bad-signature" });
    // An all-zero signature under the identity key verifies under lenient rules. Not here.
    const zero = { ...SIGNED, signature: "00".repeat(64) };
    expect(verifyCheckReport(zero, Uint8Array.from([1, ...new Uint8Array(31)])).ok).toBe(false);
  });
});

describe("verifyCheckReport: text that is not a report", () => {
  const without = (member: string) =>
    canonicalJson(Object.fromEntries(Object.entries(REPORT).filter(([name]) => name !== member)));

  it.each([
    ["not JSON", "{not json"],
    ["empty", ""],
    ["a JSON string", '"report"'],
    ["null", "null"],
    ["an array", "[]"],
    ["an empty object", "{}"],
    ["a report with an unknown member", canonicalJson({ ...REPORT, approved: true })],
    ["a report with a wrong schema tag", canonicalJson({ ...REPORT, schema: "clearshade.check/v2" })],
    ["a report with an outcome that does not exist", canonicalJson({ ...REPORT, outcome: "ok" })],
    [
      "a report claiming clear without lists",
      canonicalJson({ ...REPORT, sanctions: { result: "clear", listsVersion: null } }),
    ],
    ["a report with no sanctions member", without("sanctions")],
    ["a report with no rules member", without("rules")],
    ["a report with no outcome", without("outcome")],
  ])("refuses %s, even correctly hashed and signed", (_, canonical) => {
    const hash = blake2b256(utf8(canonical));
    const signed = { canonical, reportHash: hex(hash), signature: hex(ed25519.sign(hash, SEED)) };
    expect(verifyCheckReport(signed, PUBLIC)).toEqual({ ok: false, reason: "malformed-report" });
  });

  it("never throws, whatever it is given", () => {
    const garbage = [undefined, null, 7, {}, [], "x", new Uint8Array(64)] as unknown as string[];
    for (const canonical of garbage)
      for (const reportHash of [...garbage, SIGNED.reportHash])
        for (const signature of [...garbage, SIGNED.signature])
          expect(verifyCheckReport({ canonical, reportHash, signature }, PUBLIC).ok).toBe(false);
    for (const value of garbage) {
      expect(verifyCheckReport({ ...SIGNED, reportHash: value }, PUBLIC)).toEqual({
        ok: false,
        reason: "hash-mismatch",
      });
      expect(verifyCheckReport({ ...SIGNED, signature: value }, PUBLIC)).toEqual({
        ok: false,
        reason: "bad-signature",
      });
    }
  });
});

describe("hashCheckReport and canonicalCheckReport", () => {
  it("refuse a value that is not a report", () => {
    expect(() => hashCheckReport({ ...REPORT, outcome: "ok" } as unknown as CheckReport)).toThrow();
    expect(() => canonicalCheckReport({ ...REPORT, extra: 1 } as unknown as CheckReport)).toThrow();
    expect(() => canonicalCheckReport({} as CheckReport)).toThrow();
  });

  it("hash is blake2b-256 of the UTF-8 bytes, including text outside ASCII", () => {
    const report: CheckReport = {
      ...REPORT,
      rules: [
        {
          id: "R01",
          result: "fail",
          detail: 'Invoice seller "Müller & Söhne 茶" is not the LC beneficiary "Müller"',
        },
      ],
    };
    const canonical = canonicalCheckReport(report);
    expect(canonical).toContain("Müller & Söhne 茶");
    expect(hex(hashCheckReport(report))).toBe(hex(blake2b256(new TextEncoder().encode(canonical))));
    const signed = sign(report);
    expect(verifyCheckReport(signed, PUBLIC).ok).toBe(true);
    expect(fromHex(signed.reportHash)).toHaveLength(32);
  });
});

describe("the CheckReport schema: sanctions", () => {
  it("accepts not_screened with no lists version, and a result with the version of its lists", () => {
    expect(CheckReport.safeParse(REPORT).success).toBe(true);
    for (const result of ["clear", "potential_match"])
      expect(
        CheckReport.safeParse({ ...REPORT, sanctions: { result, listsVersion: "2026-12-01" } }).success,
      ).toBe(true);
  });

  it("never accepts a result without the lists it was screened against, or lists without a screening", () => {
    for (const sanctions of [
      { result: "clear", listsVersion: null },
      { result: "potential_match", listsVersion: null },
      { result: "clear", listsVersion: "" },
      { result: "not_screened", listsVersion: "2026-12-01" },
      { result: "clear" },
      { result: "passed", listsVersion: "2026-12-01" },
      { result: "not_screened", listsVersion: null, note: "ok" },
    ])
      expect(CheckReport.safeParse({ ...REPORT, sanctions }).success, JSON.stringify(sanctions)).toBe(false);
  });

  it("requires the sanctions member: the §10.4 shape has it", () => {
    const rest = Object.fromEntries(Object.entries(REPORT).filter(([name]) => name !== "sanctions"));
    expect(Object.keys(rest)).toHaveLength(8);
    expect(CheckReport.safeParse(rest).success).toBe(false);
  });
});
