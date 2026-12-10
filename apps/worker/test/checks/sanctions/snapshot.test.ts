import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";

import { hex, SanctionsManifest, SanctionsSnapshot, sha256 } from "@clearshade/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { buildReport } from "../../../src/checks/report.js";
import { normaliseName } from "../../../src/checks/sanctions/normalise.js";
import {
  loadSanctionsList,
  parseMatchThreshold,
  parseSanctionsList,
  sanctionsListFromEnv,
  SanctionsSnapshotError,
  snapshotStaleAlert,
} from "../../../src/checks/sanctions/snapshot.js";
import { consistent, FICTIONAL_MANIFEST, NOW, SANCTIONS, TITLE, TITLE_ID } from "../fixtures.js";

/* A made-up list for these tests. Marked as not fictional only to test how such a list is reported. */
const ENTRIES = [
  { source: "UN", id: "T-1", kind: "entity", names: ["Placeholder Shipping Organisation"] },
  { source: "OFAC-SDN", id: "T-2", kind: "vessel", names: ["MV Stand-In Seven"], imo: "9999999" },
];
const snapshotOf = (overrides: Record<string, unknown> = {}) => ({
  schema: "clearshade.sanctions-snapshot/v1",
  listsVersion: "2026-11-30",
  fictional: false,
  entries: ENTRIES,
  ...overrides,
});
const bytesOf = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));

function manifestFor(
  file: Uint8Array,
  overrides: Record<string, unknown> = {},
  snapshot: Record<string, unknown> = {},
) {
  return JSON.stringify({
    schema: "clearshade.sanctions-manifest/v1",
    listsVersion: "2026-11-30",
    retrievedAt: "2026-11-30",
    fictional: false,
    snapshot: { file: "snapshot-2026-11-30.json", sha256: hex(sha256(file)), entries: 2, ...snapshot },
    sources: [
      {
        source: "UN",
        url: "https://lists.example/un.xml",
        files: [{ name: "un.xml", sha256: "ab".repeat(32) }],
      },
    ],
    termsOfUse: "Checked for this test only.",
    ...overrides,
  });
}

describe("the fictional snapshot kept with the worker", () => {
  const manifest = SanctionsManifest.parse(JSON.parse(readFileSync(FICTIONAL_MANIFEST, "utf8")));
  const file = readFileSync(join(FICTIONAL_MANIFEST, "..", manifest.snapshot.file));

  it("loads: its file is the one the manifest pins by SHA-256", () => {
    expect(hex(sha256(file))).toBe(manifest.snapshot.sha256);
    expect(SANCTIONS.entries).toBe(manifest.snapshot.entries);
    expect(SANCTIONS.entries).toBe(8);
  });

  it("says it is fictional, in the manifest, in the snapshot and in every report screened against it", () => {
    const snapshot = SanctionsSnapshot.parse(JSON.parse(file.toString("utf8")));
    expect(manifest.fictional).toBe(true);
    expect(snapshot.fictional).toBe(true);
    expect(manifest.sources).toEqual([]);
    expect(manifest.termsOfUse).toContain("made up");
    expect(SANCTIONS.fictional).toBe(true);
    expect(SANCTIONS.listsVersion).toBe(`fictional-${manifest.listsVersion}`);
    const report = buildReport({
      titleId: TITLE_ID,
      extraction: consistent(),
      title: TITLE,
      now: NOW,
      sanctions: SANCTIONS,
    });
    expect(report.sanctions).toEqual({ result: "clear", listsVersion: "fictional-2026-12-01" });
  });

  it("every entry is marked as a test entry", () => {
    const snapshot = SanctionsSnapshot.parse(JSON.parse(file.toString("utf8")));
    for (const entry of snapshot.entries) expect(entry.id).toMatch(/^TEST-(SDN|UN)-\d{4}$/);
    // IMO numbers with a wrong check digit, so they belong to no ship.
    for (const entry of snapshot.entries.filter((e) => e.imo !== undefined)) {
      const digits = Array.from(entry.imo ?? "", Number);
      const sum = digits.slice(0, 6).reduce((total, digit, index) => total + digit * (7 - index), 0);
      expect(sum % 10).not.toBe(digits[6]);
    }
  });
});

describe("the report's lists version", () => {
  it("equals the manifest's value for a list that is not marked fictional", () => {
    const file = bytesOf(snapshotOf());
    const list = parseSanctionsList(manifestFor(file), file);
    expect(list.listsVersion).toBe("2026-11-30");
    expect(list.fictional).toBe(false);
    const report = buildReport({
      titleId: TITLE_ID,
      extraction: consistent(),
      title: TITLE,
      now: NOW,
      sanctions: list,
    });
    expect(report.sanctions).toEqual({ result: "clear", listsVersion: "2026-11-30" });
    expect(report.rules.find((rule) => rule.id === "R12")?.detail).toBe(
      "No potential match for 9 names against lists 2026-11-30 (threshold 0.92)",
    );
  });
});

describe("parsing a snapshot with its manifest", () => {
  it("accepts a plain and a gzipped snapshot", () => {
    const plain = bytesOf(snapshotOf());
    expect(parseSanctionsList(manifestFor(plain), plain).entries).toBe(2);
    const zipped = gzipSync(plain);
    const list = parseSanctionsList(manifestFor(zipped, {}, { file: "snapshot-2026-11-30.json.gz" }), zipped);
    expect(list.entries).toBe(2);
    expect(list.screen(normaliseName("Placeholder Shipping Organisation")).map((match) => match.id)).toEqual([
      "T-1",
    ]);
  });

  it("uses the threshold it is given", () => {
    const file = bytesOf(snapshotOf());
    expect(parseSanctionsList(manifestFor(file), file).threshold).toBe(0.92);
    expect(parseSanctionsList(manifestFor(file), file, { threshold: 0.95 }).threshold).toBe(0.95);
  });

  it("refuses a snapshot that is not the file the manifest pins", () => {
    const file = bytesOf(snapshotOf());
    const edited = bytesOf(snapshotOf({ entries: ENTRIES.slice(0, 1) }));
    expect(() => parseSanctionsList(manifestFor(file), edited)).toThrow(
      "not the file its manifest describes",
    );
    const oneByte = Uint8Array.from(file);
    oneByte[oneByte.length - 2] = 0x20;
    expect(() => parseSanctionsList(manifestFor(file), oneByte)).toThrow(SanctionsSnapshotError);
  });

  it.each([
    ["another version", { listsVersion: "2026-11-29" }, {}],
    ["another fictional mark", { fictional: true }, {}],
    ["another entry count", {}, { entries: 3 }],
  ])("refuses a snapshot and manifest that disagree: %s", (_, manifest, snapshot) => {
    const file = bytesOf(snapshotOf());
    expect(() => parseSanctionsList(manifestFor(file, manifest, snapshot), file)).toThrow("disagree");
  });

  it("refuses an empty snapshot: screening against nothing clears everybody", () => {
    const file = bytesOf(snapshotOf({ entries: [] }));
    expect(() => parseSanctionsList(manifestFor(file, {}, { entries: 0 }), file)).toThrow("is empty");
  });

  it.each([
    ["not JSON", "{", undefined],
    ["an empty object", "{}", undefined],
    ["an unknown member", undefined, { extra: true }],
    [
      "a snapshot file in another folder",
      undefined,
      { snapshot: { file: "../snapshot-2026-11-30.json", sha256: "ab".repeat(32), entries: 2 } },
    ],
    [
      "a snapshot file with another name",
      undefined,
      { snapshot: { file: "list.json", sha256: "ab".repeat(32), entries: 2 } },
    ],
    [
      "a source URL that is not a URL",
      undefined,
      { sources: [{ source: "UN", url: "un.xml", files: [{ name: "a", sha256: "ab".repeat(32) }] }] },
    ],
    [
      "an unknown source",
      undefined,
      {
        sources: [
          { source: "EU", url: "https://lists.example/eu", files: [{ name: "a", sha256: "ab".repeat(32) }] },
        ],
      },
    ],
    ["no terms-of-use note", undefined, { termsOfUse: "" }],
    ["a version that is not a date", undefined, { listsVersion: "latest" }],
  ])("refuses a manifest that is %s", (_, text, overrides) => {
    const file = bytesOf(snapshotOf());
    expect(() => parseSanctionsList(text ?? manifestFor(file, overrides), file)).toThrow(
      SanctionsSnapshotError,
    );
  });

  it.each([
    ["not JSON", new TextEncoder().encode("{")],
    ["not UTF-8", Uint8Array.from([0xff, 0xfe, 0xfd])],
    ["another schema", bytesOf(snapshotOf({ schema: "clearshade.sanctions-snapshot/v2" }))],
    ["an unknown member", bytesOf(snapshotOf({ outcome: "clear" }))],
    [
      "an entry with no names",
      bytesOf(snapshotOf({ entries: [{ source: "UN", id: "T-1", kind: "entity", names: [] }] })),
    ],
    [
      "an entry of an unknown kind",
      bytesOf(snapshotOf({ entries: [{ source: "UN", id: "T-1", kind: "aircraft", names: ["X"] }] })),
    ],
    [
      "an IMO number that is not seven digits",
      bytesOf(
        snapshotOf({ entries: [{ source: "UN", id: "T-1", kind: "vessel", names: ["X"], imo: "123" }] }),
      ),
    ],
  ])("refuses a snapshot that is %s", (_, file) => {
    expect(() => parseSanctionsList(manifestFor(file), file)).toThrow(SanctionsSnapshotError);
  });

  it("refuses a file named .gz that is not gzip", () => {
    const file = bytesOf(snapshotOf());
    expect(() =>
      parseSanctionsList(manifestFor(file, {}, { file: "snapshot-2026-11-30.json.gz" }), file),
    ).toThrow("cannot be read");
  });

  it("its errors never quote a listed name", () => {
    const file = bytesOf(snapshotOf({ extra: "Placeholder Shipping Organisation" }));
    try {
      parseSanctionsList(manifestFor(file), file);
      expect.unreachable();
    } catch (error) {
      expect(String(error)).not.toContain("Placeholder");
    }
  });
});

describe("loading from files named by configuration", () => {
  let folder: string;
  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), "sanctions-snapshot-"));
  });
  afterEach(() => rmSync(folder, { recursive: true, force: true }));

  function write(snapshot: Uint8Array, manifest: string) {
    writeFileSync(join(folder, "snapshot-2026-11-30.json"), snapshot);
    writeFileSync(join(folder, "manifest.json"), manifest);
    return join(folder, "manifest.json");
  }

  it("reads the manifest and the snapshot beside it", () => {
    const file = bytesOf(snapshotOf());
    const list = loadSanctionsList(write(file, manifestFor(file)));
    expect(list.listsVersion).toBe("2026-11-30");
    expect(list.screenImo("9999999").map((match) => match.id)).toEqual(["T-2"]);
  });

  it("no list is configured when the setting is unset or empty", () => {
    expect(sanctionsListFromEnv({})).toBeNull();
    expect(sanctionsListFromEnv({ SANCTIONS_MANIFEST_FILE: "" })).toBeNull();
  });

  it("loads the configured list with the configured threshold", () => {
    const file = bytesOf(snapshotOf());
    const manifestFile = write(file, manifestFor(file));
    expect(sanctionsListFromEnv({ SANCTIONS_MANIFEST_FILE: manifestFile })?.threshold).toBe(0.92);
    const strict = sanctionsListFromEnv({
      SANCTIONS_MANIFEST_FILE: manifestFile,
      SANCTIONS_MATCH_THRESHOLD: "0.97",
    });
    expect(strict?.threshold).toBe(0.97);
    expect(sanctionsListFromEnv({ SANCTIONS_MANIFEST_FILE: FICTIONAL_MANIFEST })?.listsVersion).toBe(
      "fictional-2026-12-01",
    );
  });

  it("a configured list that cannot be loaded is an error, never 'no list'", () => {
    expect(() => sanctionsListFromEnv({ SANCTIONS_MANIFEST_FILE: join(folder, "missing.json") })).toThrow();
    const file = bytesOf(snapshotOf());
    const manifestFile = write(bytesOf(snapshotOf({ entries: ENTRIES.slice(1) })), manifestFor(file));
    expect(() => sanctionsListFromEnv({ SANCTIONS_MANIFEST_FILE: manifestFile })).toThrow(
      SanctionsSnapshotError,
    );
  });

  it("does not follow a manifest to a file outside its folder", () => {
    const file = bytesOf(snapshotOf());
    writeFileSync(join(folder, "elsewhere.json"), file);
    const manifest = manifestFor(file, {}, { file: "../elsewhere.json" });
    writeFileSync(join(folder, "manifest.json"), manifest);
    expect(() => loadSanctionsList(join(folder, "manifest.json"))).toThrow("not in the expected form");
  });

  it("a bad threshold is an error even when no list is configured", () => {
    expect(() => sanctionsListFromEnv({ SANCTIONS_MATCH_THRESHOLD: "5" })).toThrow(SanctionsSnapshotError);
  });
});

describe("the match threshold setting", () => {
  it("defaults to 0.92", () => {
    expect(parseMatchThreshold(undefined)).toBe(0.92);
    expect(parseMatchThreshold("")).toBe(0.92);
  });

  it.each([
    ["0.92", 0.92],
    ["0.919", 0.919],
    ["0.920", 0.92],
    ["0.5", 0.5],
    ["1", 1],
    ["1.0", 1],
  ])("reads %s", (text, expected) => {
    expect(parseMatchThreshold(text)).toBe(expected);
  });

  it.each([
    "0.49",
    "0",
    "1.01",
    "2",
    "5",
    "-0.92",
    "+0.92",
    ".92",
    "0,92",
    "92%",
    "1e0",
    "NaN",
    "Infinity",
    " 0.92",
    "high",
  ])("refuses %j", (text) => {
    expect(() => parseMatchThreshold(text)).toThrow(
      "SANCTIONS_MATCH_THRESHOLD must be a number from 0.5 to 1",
    );
  });
});

describe("the stale-snapshot alert", () => {
  const list = { listsVersion: "2026-12-01", snapshotDate: "2026-12-01" };

  it("is nothing while the snapshot is at most 30 days old", () => {
    expect(snapshotStaleAlert(list, new Date("2026-12-01T00:00:00Z"))).toBeNull();
    expect(snapshotStaleAlert(list, new Date("2026-12-31T23:59:59.999Z"))).toBeNull();
    expect(snapshotStaleAlert(SANCTIONS, NOW)).toBeNull();
  });

  it("is a warning with alert sanctions-snapshot-stale from day 31", () => {
    expect(snapshotStaleAlert(list, new Date("2027-01-01T00:00:00Z"))).toEqual({
      level: "warn",
      alert: "sanctions-snapshot-stale",
      listsVersion: "2026-12-01",
      ageDays: 31,
    });
    expect(snapshotStaleAlert(SANCTIONS, new Date("2027-03-01T12:00:00Z"))).toMatchObject({
      alert: "sanctions-snapshot-stale",
      listsVersion: "fictional-2026-12-01",
      ageDays: 90,
    });
  });

  it("refuses a clock or a date that is not one", () => {
    expect(() => snapshotStaleAlert(list, new Date("x"))).toThrow(RangeError);
    expect(() => snapshotStaleAlert({ listsVersion: "x", snapshotDate: "x" }, NOW)).toThrow(RangeError);
  });
});
