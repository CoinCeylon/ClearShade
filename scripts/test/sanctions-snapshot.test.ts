import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

import { hex, SanctionsManifest, SanctionsSnapshot, sha256 } from "@clearshade/shared";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  makeSnapshot,
  parseCsv,
  parseOfacSdn,
  parseUnConsolidated,
  parseXml,
  type SnapshotInput,
} from "../src/lib/sanctions-snapshot.js";

/*
 * Raw files in the layouts the script reads, with made-up entries only. No real list was downloaded to
 * write these, and no name here is a real listed person, organisation or ship.
 */
const SDN = [
  '9001,"BLACKLISTED TRADING COMPANY LIMITED",-0- ,"TEST",-0- ,-0- ,-0- ,-0- ,-0- ,-0- ,-0- ,"A made-up entry, with a comma."',
  '9002,"EXAMPLOV, Ivan Testovich","individual","TEST","Director",-0- ,-0- ,-0- ,-0- ,-0- ,-0- ,"DOB 01 Jan 1970; a ""quoted"" remark."',
  '9003,"SANCTIONED STAR","vessel","TEST",-0- ,"TST1","Bulk Carrier","10000","5000","None",-0- ,"Vessel Registration Identification IMO 9999999."',
  '9004,"PLACEHOLDER AIR ONE","aircraft","TEST",-0- ,-0- ,-0- ,-0- ,-0- ,-0- ,-0- ,-0- ',
  "\u001A",
].join("\r\n");
const ALT = [
  '9001,1,"aka","Blacklisted Trading FZE",-0- ',
  '9002,2,"aka","Ivan EXAMPLOV",-0- ',
  '9002,3,"fka","Ivan EXAMPLOV",-0- ',
  '9004,4,"aka","Placeholder Air",-0- ',
].join("\r\n");
const UN = `<?xml version="1.0" encoding="UTF-8"?>
<!-- made-up entries -->
<CONSOLIDATED_LIST xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" dateGenerated="2026-12-01T00:00:00.000Z">
  <INDIVIDUALS>
    <INDIVIDUAL>
      <DATAID>700001</DATAID>
      <FIRST_NAME>Placeholder</FIRST_NAME>
      <SECOND_NAME>Qwertyson</SECOND_NAME>
      <THIRD_NAME/>
      <UN_LIST_TYPE>Test</UN_LIST_TYPE>
      <REFERENCE_NUMBER>TSi.001</REFERENCE_NUMBER>
      <INDIVIDUAL_ALIAS><QUALITY>Good</QUALITY><ALIAS_NAME>P. Qwertyson &amp; Sons</ALIAS_NAME></INDIVIDUAL_ALIAS>
      <INDIVIDUAL_ALIAS><QUALITY>Low</QUALITY><ALIAS_NAME></ALIAS_NAME></INDIVIDUAL_ALIAS>
    </INDIVIDUAL>
  </INDIVIDUALS>
  <ENTITIES>
    <ENTITY>
      <DATAID>700002</DATAID>
      <FIRST_NAME>Fictional Front Organisation</FIRST_NAME>
      <REFERENCE_NUMBER>TSe.001</REFERENCE_NUMBER>
      <ENTITY_ALIAS><ALIAS_NAME><![CDATA[FFO Holdings]]></ALIAS_NAME></ENTITY_ALIAS>
      <ENTITY_ALIAS><ALIAS_NAME>X&#246;rnqvist Fa&#xE7;ade</ALIAS_NAME></ENTITY_ALIAS>
    </ENTITY>
    <ENTITY>
      <DATAID>700003</DATAID>
      <FIRST_NAME>Ocean Shadow Logistics</FIRST_NAME>
    </ENTITY>
  </ENTITIES>
</CONSOLIDATED_LIST>
`;

const bytes = (text: string) => new TextEncoder().encode(text);
const input = (overrides: Partial<SnapshotInput> = {}): SnapshotInput => ({
  retrievedAt: "2026-12-01",
  termsOfUse: "Made-up files for a test; nothing to redistribute.",
  ofac: {
    url: "https://lists.example/ofac/sdn",
    sdn: { name: "sdn.csv", bytes: bytes(SDN) },
    alt: { name: "alt.csv", bytes: bytes(ALT) },
  },
  un: {
    url: "https://lists.example/un/consolidated.xml",
    file: { name: "consolidated.xml", bytes: bytes(UN) },
  },
  ...overrides,
});

describe("reading delimited files", () => {
  it("reads quoted fields, doubled quotes, commas and line breaks inside quotes", () => {
    expect(parseCsv('1,"a, b","say ""hi""",plain\r\n2,"two\nlines",,\n')).toEqual([
      ["1", "a, b", 'say "hi"', "plain"],
      ["2", "two\nlines", "", ""],
    ]);
  });

  it("drops an empty last line and the end-of-file mark, and keeps a last line with no line break", () => {
    expect(parseCsv("1,2\r\n\u001A")).toEqual([["1", "2"]]);
    expect(parseCsv("1,2\n\n")).toEqual([["1", "2"]]);
    expect(parseCsv("1,2\n3,4")).toEqual([
      ["1", "2"],
      ["3", "4"],
    ]);
    expect(parseCsv("")).toEqual([]);
  });

  it("refuses a file that ends inside a quoted field", () => {
    expect(() => parseCsv('1,"never closed')).toThrow("ends inside a quoted field");
  });
});

describe("the OFAC SDN reader", () => {
  it("reads entities, individuals and vessels with their aliases and IMO numbers, and leaves aircraft out", () => {
    expect(parseOfacSdn(SDN, ALT)).toEqual({
      aircraft: 1,
      entries: [
        {
          source: "OFAC-SDN",
          id: "9001",
          kind: "entity",
          names: ["BLACKLISTED TRADING COMPANY LIMITED", "Blacklisted Trading FZE"],
        },
        {
          source: "OFAC-SDN",
          id: "9002",
          kind: "individual",
          names: ["EXAMPLOV, Ivan Testovich", "Ivan EXAMPLOV"],
        },
        { source: "OFAC-SDN", id: "9003", kind: "vessel", names: ["SANCTIONED STAR"], imo: "9999999" },
      ],
    });
  });

  it("works without the alias file", () => {
    expect(parseOfacSdn(SDN).entries.map((entry) => entry.names.length)).toEqual([1, 1, 1]);
  });

  it.each([
    ["a line with a field missing", '9001,"NAME",-0- ,"TEST"', "sdn.csv line 1: expected 12 fields, found 4"],
    [
      "an entry number that is not a number",
      SDN.replace("9002,", "x9002,"),
      "sdn.csv line 2: the entry number",
    ],
    [
      "an entry with no name",
      SDN.replace('"SANCTIONED STAR"', "-0- "),
      "sdn.csv line 3: the entry has no name",
    ],
    [
      "a repeated entry number",
      SDN.replace("9002,", "9001,"),
      "sdn.csv line 2: the entry number is repeated",
    ],
    ["an unknown type", SDN.replace('"vessel"', '"submarine"'), "sdn.csv line 3: unknown entry type"],
    [
      "a header line",
      `ent_num,SDN_Name,SDN_Type,Program,Title,Call_Sign,Vess_type,Tonnage,GRT,Vess_flag,Vess_owner,Remarks\r\n${SDN}`,
      "sdn.csv line 1: the entry number",
    ],
    ["no entries", "", "sdn.csv has no entries"],
  ])("refuses %s, naming the line and not its content", (_, sdn, message) => {
    expect(() => parseOfacSdn(sdn, ALT)).toThrow(message);
    try {
      parseOfacSdn(sdn, ALT);
    } catch (error) {
      expect(String(error)).not.toMatch(/BLACKLISTED|EXAMPLOV|SANCTIONED STAR/);
    }
  });

  it("refuses an alias file that is not laid out as expected", () => {
    expect(() => parseOfacSdn(SDN, '9001,1,"aka"')).toThrow("alt.csv line 1: expected 5 fields, found 3");
    expect(() => parseOfacSdn(SDN, 'x,1,"aka","Name",-0- ')).toThrow("alt.csv line 1: the entry number");
    expect(() => parseOfacSdn(SDN, '9001,1,"aka",-0- ,-0- ')).toThrow(
      "alt.csv line 1: the alias has no name",
    );
  });
});

describe("the XML reader", () => {
  it("reads nested elements and text, with the five standard entities, numeric ones and CDATA", () => {
    const root = parseXml(
      '<?xml version="1.0"?><a x="1"><b>one &amp; two &#65;&#x42;</b><c/><b><![CDATA[<raw>]]></b></a>',
    );
    expect(root.name).toBe("a");
    expect(root.children.map((child) => [child.name, child.text])).toEqual([
      ["b", "one & two AB"],
      ["c", ""],
      ["b", "<raw>"],
    ]);
  });

  it.each([
    ["a document type declaration", '<!DOCTYPE a [<!ENTITY x "y">]><a>&x;</a>', "document type declaration"],
    ["an entity that is not standard", "<a>&nbsp;</a>", "not one of the five standard ones"],
    ["an element closed out of turn", "<a><b></a></b>", "out of turn"],
    ["an element left open", "<a><b>", "ends inside an element"],
    ["two root elements", "<a/><b/>", "one root element"],
    ["a stray angle bracket", "<a> < </a>", "malformed"],
    ["no element at all", "just text", "one root element"],
    ["very deep nesting", "<a>".repeat(100), "nested too deeply"],
  ])("refuses %s", (_, xml, message) => {
    expect(() => parseXml(xml)).toThrow(message);
  });
});

describe("the UN consolidated list reader", () => {
  it("reads individuals and entities with their aliases; the reference number is the entry's ID", () => {
    expect(parseUnConsolidated(UN)).toEqual([
      {
        source: "UN",
        id: "TSi.001",
        kind: "individual",
        names: ["Placeholder Qwertyson", "P. Qwertyson & Sons"],
      },
      {
        source: "UN",
        id: "TSe.001",
        kind: "entity",
        names: ["Fictional Front Organisation", "FFO Holdings", "Xörnqvist Façade"],
      },
      { source: "UN", id: "700003", kind: "entity", names: ["Ocean Shadow Logistics"] },
    ]);
  });

  it.each([
    [
      "another root element",
      UN.replaceAll("CONSOLIDATED_LIST", "LIST"),
      "root element is not CONSOLIDATED_LIST",
    ],
    ["no ENTITIES element", UN.replace(/<ENTITIES>[\s\S]*<\/ENTITIES>/, ""), "no INDIVIDUALS or no ENTITIES"],
    [
      "an entry with no name",
      UN.replace("<FIRST_NAME>Ocean Shadow Logistics</FIRST_NAME>", ""),
      "ENTITY 2 has no name",
    ],
    [
      "an entry with no identifier",
      UN.replace("<DATAID>700003</DATAID>", ""),
      "ENTITY 2 has no REFERENCE_NUMBER",
    ],
    ["no entries", "<CONSOLIDATED_LIST><INDIVIDUALS/><ENTITIES/></CONSOLIDATED_LIST>", "has no entries"],
  ])("refuses a file with %s", (_, xml, message) => {
    expect(() => parseUnConsolidated(xml)).toThrow(message);
  });
});

describe("the snapshot and its manifest", () => {
  afterEach(() => vi.unstubAllGlobals());
  const made = makeSnapshot(input());

  it("writes a gzipped snapshot in the shape the worker reads, sorted by source and ID", () => {
    expect(made.fileName).toBe("snapshot-2026-12-01.json.gz");
    const snapshot = SanctionsSnapshot.parse(JSON.parse(gunzipSync(made.file).toString("utf8")));
    expect(snapshot.listsVersion).toBe("2026-12-01");
    expect(snapshot.fictional).toBe(false);
    expect(snapshot.entries.map((entry) => `${entry.source} ${entry.id}`)).toEqual([
      "OFAC-SDN 9001",
      "OFAC-SDN 9002",
      "OFAC-SDN 9003",
      "UN 700003",
      "UN TSe.001",
      "UN TSi.001",
    ]);
    expect(made.counts).toEqual({ ofac: 3, un: 3, aircraftLeftOut: 1 });
  });

  it("records the source URLs, the retrieval date, the hash of each raw file and the terms-of-use note", () => {
    expect(SanctionsManifest.parse(made.manifest)).toEqual(made.manifest);
    expect(made.manifest).toEqual({
      schema: "clearshade.sanctions-manifest/v1",
      listsVersion: "2026-12-01",
      retrievedAt: "2026-12-01",
      fictional: false,
      snapshot: { file: "snapshot-2026-12-01.json.gz", sha256: hex(sha256(made.file)), entries: 6 },
      sources: [
        {
          source: "OFAC-SDN",
          url: "https://lists.example/ofac/sdn",
          files: [
            { name: "sdn.csv", sha256: hex(sha256(bytes(SDN))) },
            { name: "alt.csv", sha256: hex(sha256(bytes(ALT))) },
          ],
        },
        {
          source: "UN",
          url: "https://lists.example/un/consolidated.xml",
          files: [{ name: "consolidated.xml", sha256: hex(sha256(bytes(UN))) }],
        },
      ],
      termsOfUse: "Made-up files for a test; nothing to redistribute.",
    });
  });

  it("gives the same bytes for the same raw files", () => {
    const again = makeSnapshot(input());
    expect(hex(sha256(again.file))).toBe(hex(sha256(made.file)));
    expect(again.manifest).toEqual(made.manifest);
  });

  it("builds from one source alone", () => {
    const { ofac: _ofac, ...unOnly } = input();
    expect(_ofac).toBeDefined();
    expect(makeSnapshot(unOnly).manifest.sources.map((source) => source.source)).toEqual(["UN"]);
    const { un: _un, ...ofacOnly } = input();
    expect(_un).toBeDefined();
    expect(makeSnapshot(ofacOnly).manifest.snapshot.entries).toBe(3);
  });

  it.each([
    ["no raw file", { ofac: undefined, un: undefined }, "at least one raw list file"],
    ["no terms-of-use note", { termsOfUse: "  " }, "terms-of-use check"],
    ["a retrieval date that is not a date", { retrievedAt: "today" }, ""],
    [
      "a source URL that is not a URL",
      { un: { url: "consolidated.xml", file: { name: "c.xml", bytes: bytes(UN) } } },
      "",
    ],
    [
      "a raw file that is not UTF-8",
      {
        un: {
          url: "https://lists.example/un",
          file: { name: "c.xml", bytes: Uint8Array.from([0xff, 0xfe]) },
        },
      },
      "",
    ],
  ] as [string, Partial<SnapshotInput>, string][])("refuses %s", (_, overrides, message) => {
    expect(() => makeSnapshot(input(overrides))).toThrow(message);
  });

  it("makes no network request: the script reads files and nothing else", () => {
    vi.stubGlobal("fetch", () => {
      throw new Error("the network is disabled");
    });
    expect(() => makeSnapshot(input())).not.toThrow();
    for (const file of ["../src/lib/sanctions-snapshot.ts", "../src/sanctions-snapshot.ts"]) {
      const source = readFileSync(fileURLToPath(new URL(file, import.meta.url)), "utf8");
      expect(source, file).not.toMatch(
        /node:(http|https|http2|net|tls|dgram|dns)|\bfetch\s*\(|XMLHttpRequest/,
      );
    }
  });
});
