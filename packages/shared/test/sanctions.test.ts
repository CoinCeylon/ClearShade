import { describe, expect, it } from "vitest";

import { SanctionsEntry, SanctionsManifest, SanctionsSnapshot } from "../src/index.js";

/* Made-up entries only. */
const entry = { source: "UN", id: "TEST-UN-0001", kind: "entity", names: ["Fictional Front Organisation"] };
const snapshot = {
  schema: "clearshade.sanctions-snapshot/v1",
  listsVersion: "2026-12-01",
  fictional: true,
  entries: [entry],
};
const manifest = {
  schema: "clearshade.sanctions-manifest/v1",
  listsVersion: "2026-12-01",
  retrievedAt: "2026-12-01",
  fictional: true,
  snapshot: { file: "snapshot-2026-12-01.json.gz", sha256: "ab".repeat(32), entries: 1 },
  sources: [
    {
      source: "OFAC-SDN",
      url: "https://lists.example/sdn",
      files: [{ name: "sdn.csv", sha256: "cd".repeat(32) }],
    },
  ],
  termsOfUse: "Made up for a test.",
};

describe("a sanctions entry", () => {
  it("has a source, an identifier, a kind and at least one name; a vessel may have an IMO number", () => {
    expect(SanctionsEntry.safeParse(entry).success).toBe(true);
    const vessel = {
      source: "OFAC-SDN",
      id: "TEST-SDN-0003",
      kind: "vessel",
      names: ["SANCTIONED STAR"],
      imo: "9999999",
    };
    expect(SanctionsEntry.safeParse(vessel).success).toBe(true);
    expect(SanctionsEntry.safeParse({ ...entry, kind: "individual" }).success).toBe(true);
  });

  it.each([
    ["no names", { ...entry, names: [] }],
    ["an empty name", { ...entry, names: [""] }],
    ["an unknown source", { ...entry, source: "EU" }],
    ["an unknown kind", { ...entry, kind: "aircraft" }],
    ["no identifier", { ...entry, id: "" }],
    ["an IMO number of six digits", { ...entry, imo: "999999" }],
    ["an IMO number of eight digits", { ...entry, imo: "99999999" }],
    ["an IMO number with a letter", { ...entry, imo: "999999X" }],
    ["an unknown member", { ...entry, cleared: true }],
  ])("refuses %s", (_, value) => {
    expect(SanctionsEntry.safeParse(value).success).toBe(false);
  });
});

describe("a sanctions snapshot", () => {
  it("has the schema tag, a dated version, the fictional mark and the entries", () => {
    expect(SanctionsSnapshot.safeParse(snapshot).success).toBe(true);
  });

  it.each([
    ["another schema tag", { ...snapshot, schema: "clearshade.sanctions-snapshot/v2" }],
    ["a version that is not a date", { ...snapshot, listsVersion: "latest" }],
    ["no fictional mark", { schema: snapshot.schema, listsVersion: snapshot.listsVersion, entries: [entry] }],
    ["an entry that is not valid", { ...snapshot, entries: [{ ...entry, names: [] }] }],
    ["an unknown member", { ...snapshot, result: "clear" }],
  ])("refuses %s", (_, value) => {
    expect(SanctionsSnapshot.safeParse(value).success).toBe(false);
  });
});

describe("a sanctions manifest", () => {
  it("records the sources, the retrieval date, the file hashes and the terms-of-use note", () => {
    expect(SanctionsManifest.safeParse(manifest).success).toBe(true);
    expect(SanctionsManifest.safeParse({ ...manifest, sources: [] }).success).toBe(true);
    const plain = { ...manifest, snapshot: { ...manifest.snapshot, file: "snapshot-2026-12-01.json" } };
    expect(SanctionsManifest.safeParse(plain).success).toBe(true);
  });

  it.each([
    "../snapshot-2026-12-01.json",
    "/etc/snapshot-2026-12-01.json",
    "folder/snapshot-2026-12-01.json",
    "snapshot-2026-12-01.json/../../x",
    "snapshot.json",
    "list-2026-12-01.json",
    "snapshot-2026-12-01.txt",
    "",
  ])("refuses the snapshot file name %j: only a plain file beside the manifest", (file) => {
    expect(
      SanctionsManifest.safeParse({ ...manifest, snapshot: { ...manifest.snapshot, file } }).success,
    ).toBe(false);
  });

  it.each([
    [
      "a hash that is not 32 bytes of lower-case hex",
      { snapshot: { ...manifest.snapshot, sha256: "AB".repeat(32) } },
    ],
    ["a negative entry count", { snapshot: { ...manifest.snapshot, entries: -1 } }],
    ["no terms-of-use note", { termsOfUse: "" }],
    ["a retrieval date that is not a date", { retrievedAt: "1 December 2026" }],
    ["a source with no files", { sources: [{ source: "UN", url: "https://lists.example/un", files: [] }] }],
    [
      "a source URL that is not a URL",
      { sources: [{ source: "UN", url: "un.xml", files: manifest.sources[0]?.files }] },
    ],
    ["an unknown member", { approved: true }],
  ])("refuses %s", (_, overrides) => {
    expect(SanctionsManifest.safeParse({ ...manifest, ...overrides }).success).toBe(false);
  });
});
