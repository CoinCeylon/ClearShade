import { gzipSync } from "node:zlib";

import {
  hex,
  SANCTIONS_MANIFEST_SCHEMA,
  SANCTIONS_SNAPSHOT_SCHEMA,
  SanctionsManifest,
  SanctionsSnapshot,
  sha256,
  type SanctionsEntry,
} from "@clearshade/shared";

/*
 * Turns raw sanctions list files into the snapshot rule R12 screens against (#59).
 *
 * The raw files are downloaded by a person from the official sources; nothing here touches the network.
 * Two layouts are read:
 *  - the OFAC SDN list as delimited files: sdn.csv, and alt.csv for the aliases;
 *  - the UN Security Council consolidated list as XML.
 * Both readers are strict: a file that is not laid out as expected stops the script with the line or
 * element that is wrong, rather than giving a snapshot with names missing. An error names the place,
 * never the content.
 */

/** A delimited file as rows of fields: quoted fields, doubled quotes, and line breaks inside quotes. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let value = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch !== '"') value += ch;
      else if (text[i + 1] === '"') {
        value += '"';
        i += 1;
      } else quoted = false;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") {
      row.push(value);
      value = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i += 1;
      row.push(value);
      rows.push(row);
      row = [];
      value = "";
    } else value += ch;
  }
  if (quoted) throw new Error("the file ends inside a quoted field");
  if (value !== "" || row.length > 0) rows.push([...row, value]);
  // A last line that is empty or holds only the end-of-file mark of old DOS files is not a row.
  return rows.filter(
    (fields) => !(fields.length === 1 && (fields[0] ?? "").replaceAll("\u001A", "").trim() === ""),
  );
}

/** OFAC writes "-0-" for an empty field. */
const blank = (value: string | undefined): string => {
  const trimmed = (value ?? "").trim();
  return trimmed === "-0-" ? "" : trimmed;
};

const SDN_COLUMNS = 12;
const ALT_COLUMNS = 5;

/**
 * The OFAC SDN list from sdn.csv (12 fields: number, name, type, programme, title, call sign, vessel
 * type, tonnage, GRT, flag, owner, remarks) and alt.csv (5 fields: number, alias number, alias type,
 * alias name, remarks). Aircraft are left out: R12 screens parties and vessels.
 */
export function parseOfacSdn(
  sdnCsv: string,
  altCsv?: string,
): { entries: SanctionsEntry[]; aircraft: number } {
  const byNumber = new Map<string, SanctionsEntry>();
  let aircraft = 0;
  parseCsv(sdnCsv).forEach((fields, index) => {
    const line = index + 1;
    if (fields.length !== SDN_COLUMNS)
      throw new Error(`sdn.csv line ${line}: expected ${SDN_COLUMNS} fields, found ${fields.length}`);
    const number = blank(fields[0]);
    const name = blank(fields[1]);
    const type = blank(fields[2]).toLowerCase();
    if (!/^\d+$/.test(number)) throw new Error(`sdn.csv line ${line}: the entry number is not a number`);
    if (name === "") throw new Error(`sdn.csv line ${line}: the entry has no name`);
    if (byNumber.has(number)) throw new Error(`sdn.csv line ${line}: the entry number is repeated`);
    if (type === "aircraft") {
      aircraft += 1;
      return;
    }
    if (type !== "" && type !== "individual" && type !== "vessel")
      throw new Error(`sdn.csv line ${line}: unknown entry type`);
    const kind = type === "" ? "entity" : type;
    const imo = kind === "vessel" ? /\bIMO\s+(\d{7})\b/.exec(blank(fields[11]))?.[1] : undefined;
    byNumber.set(number, { source: "OFAC-SDN", id: number, kind, names: [name], ...(imo ? { imo } : {}) });
  });

  if (altCsv !== undefined)
    parseCsv(altCsv).forEach((fields, index) => {
      const line = index + 1;
      if (fields.length !== ALT_COLUMNS)
        throw new Error(`alt.csv line ${line}: expected ${ALT_COLUMNS} fields, found ${fields.length}`);
      const number = blank(fields[0]);
      const alias = blank(fields[3]);
      if (!/^\d+$/.test(number)) throw new Error(`alt.csv line ${line}: the entry number is not a number`);
      if (alias === "") throw new Error(`alt.csv line ${line}: the alias has no name`);
      const entry = byNumber.get(number);
      // An alias of an aircraft, which was left out, has no entry here.
      if (entry && !entry.names.includes(alias)) entry.names.push(alias);
    });

  if (byNumber.size === 0) throw new Error("sdn.csv has no entries");
  return { entries: [...byNumber.values()], aircraft };
}

type Element = { name: string; children: Element[]; text: string };

const ENTITIES: Readonly<Record<string, string>> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

function decode(text: string): string {
  return text.replace(/&(#x[0-9a-fA-F]{1,6}|#\d{1,7}|[a-z]+);/g, (whole, body: string) => {
    if (body.startsWith("#x")) return String.fromCodePoint(Number.parseInt(body.slice(2), 16));
    if (body.startsWith("#")) return String.fromCodePoint(Number.parseInt(body.slice(1), 10));
    if (Object.hasOwn(ENTITIES, body)) return ENTITIES[body] ?? whole;
    throw new Error(`the XML uses an entity that is not one of the five standard ones`);
  });
}

/**
 * A small XML reader for a data file of nested elements and text. Attributes, comments and processing
 * instructions are skipped. A document type declaration is refused, so no entity can be defined.
 */
export function parseXml(text: string): Element {
  if (/<!DOCTYPE/i.test(text)) throw new Error("the XML has a document type declaration; it is not read");
  const root: Element = { name: "", children: [], text: "" };
  const open: Element[] = [root];
  const token =
    /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!\[CDATA\[([\s\S]*?)\]\]>|<(\/?)([A-Za-z_][\w.-]*)(?:\s[^<>]*?)?(\/?)>|([^<]+)/g;
  let at = 0;
  for (let match = token.exec(text); match !== null; match = token.exec(text)) {
    if (match.index !== at) throw new Error(`the XML is malformed at character ${at}`);
    at = token.lastIndex;
    const top = open[open.length - 1] ?? root;
    const [, cdata, closing, name, selfClosing, chars] = match;
    if (cdata !== undefined) top.text += cdata;
    else if (chars !== undefined) top.text += decode(chars);
    else if (name !== undefined) {
      if (closing === "/") {
        if (open.length < 2 || top.name !== name) throw new Error(`the XML closes <${name}> out of turn`);
        open.pop();
      } else {
        const element: Element = { name, children: [], text: "" };
        top.children.push(element);
        if (selfClosing !== "/") open.push(element);
        if (open.length > 64) throw new Error("the XML is nested too deeply");
      }
    }
  }
  if (at !== text.length) throw new Error(`the XML is malformed at character ${at}`);
  if (open.length !== 1) throw new Error("the XML ends inside an element");
  const [document, ...others] = root.children;
  if (document === undefined || others.length > 0) throw new Error("the XML does not have one root element");
  return document;
}

const child = (element: Element, name: string) => element.children.find((c) => c.name === name);
const children = (element: Element, name: string) => element.children.filter((c) => c.name === name);
const textOf = (element: Element | undefined) => (element?.text ?? "").replace(/\s+/g, " ").trim();

/**
 * The UN Security Council consolidated list: CONSOLIDATED_LIST with INDIVIDUALS/INDIVIDUAL and
 * ENTITIES/ENTITY, each with FIRST_NAME to FOURTH_NAME, a REFERENCE_NUMBER (or DATAID) and aliases in
 * INDIVIDUAL_ALIAS/ALIAS_NAME or ENTITY_ALIAS/ALIAS_NAME.
 */
export function parseUnConsolidated(xml: string): SanctionsEntry[] {
  const root = parseXml(xml);
  if (root.name !== "CONSOLIDATED_LIST")
    throw new Error("the UN file's root element is not CONSOLIDATED_LIST");
  const individuals = child(root, "INDIVIDUALS");
  const entities = child(root, "ENTITIES");
  if (individuals === undefined || entities === undefined)
    throw new Error("the UN file has no INDIVIDUALS or no ENTITIES element");

  const read = (element: Element, kind: "individual" | "entity", position: number): SanctionsEntry => {
    const where = `${kind === "individual" ? "INDIVIDUAL" : "ENTITY"} ${position}`;
    const id = textOf(child(element, "REFERENCE_NUMBER")) || textOf(child(element, "DATAID"));
    if (id === "") throw new Error(`the UN file's ${where} has no REFERENCE_NUMBER or DATAID`);
    const name = ["FIRST_NAME", "SECOND_NAME", "THIRD_NAME", "FOURTH_NAME"]
      .map((part) => textOf(child(element, part)))
      .filter((part) => part !== "")
      .join(" ");
    if (name === "") throw new Error(`the UN file's ${where} has no name`);
    const names = [name];
    for (const alias of children(element, kind === "individual" ? "INDIVIDUAL_ALIAS" : "ENTITY_ALIAS")) {
      const aliasName = textOf(child(alias, "ALIAS_NAME"));
      if (aliasName !== "" && !names.includes(aliasName)) names.push(aliasName);
    }
    return { source: "UN", id, kind, names };
  };

  const entries = [
    ...children(individuals, "INDIVIDUAL").map((element, index) => read(element, "individual", index + 1)),
    ...children(entities, "ENTITY").map((element, index) => read(element, "entity", index + 1)),
  ];
  if (entries.length === 0) throw new Error("the UN file has no entries");
  return entries;
}

export type RawFile = { name: string; bytes: Uint8Array };
export type SnapshotInput = {
  /** The day the raw files were downloaded: it is the snapshot's `listsVersion`. */
  retrievedAt: string;
  /** What the terms of use of each source say about bundling and redistribution, and who checked. */
  termsOfUse: string;
  ofac?: { url: string; sdn: RawFile; alt?: RawFile };
  un?: { url: string; file: RawFile };
};

/** About 5 MB: a larger snapshot is built on each machine instead of being committed. */
export const MAX_COMMITTED_BYTES = 5_000_000;

const utf8 = (bytes: Uint8Array) => new TextDecoder("utf-8", { fatal: true }).decode(bytes);
const order = (a: SanctionsEntry, b: SanctionsEntry) =>
  a.source !== b.source ? (a.source < b.source ? -1 : 1) : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;

/**
 * The snapshot file (gzipped JSON) and its manifest for the given raw files. On one machine the same raw
 * files give the same bytes: entries are sorted, and the gzip header carries no time.
 */
export function makeSnapshot(input: SnapshotInput): {
  fileName: string;
  file: Uint8Array;
  manifest: SanctionsManifest;
  counts: { ofac: number; un: number; aircraftLeftOut: number };
} {
  if (!input.ofac && !input.un) throw new Error("give at least one raw list file");
  if (input.termsOfUse.trim() === "")
    throw new Error("record the result of the terms-of-use check with --terms before a snapshot is written");

  const ofac = input.ofac
    ? parseOfacSdn(utf8(input.ofac.sdn.bytes), input.ofac.alt ? utf8(input.ofac.alt.bytes) : undefined)
    : { entries: [], aircraft: 0 };
  const un = input.un ? parseUnConsolidated(utf8(input.un.file.bytes)) : [];

  const snapshot = SanctionsSnapshot.parse({
    schema: SANCTIONS_SNAPSHOT_SCHEMA,
    listsVersion: input.retrievedAt,
    fictional: false,
    entries: [...ofac.entries, ...un].sort(order),
  });
  // mtime 0 is zlib's default for the header; the level is fixed so the bytes do not depend on defaults.
  const file = gzipSync(new TextEncoder().encode(`${JSON.stringify(snapshot)}\n`), { level: 9 });
  const fileName = `snapshot-${input.retrievedAt}.json.gz`;
  const hashed = (raw: RawFile) => ({ name: raw.name, sha256: hex(sha256(raw.bytes)) });

  const manifest = SanctionsManifest.parse({
    schema: SANCTIONS_MANIFEST_SCHEMA,
    listsVersion: input.retrievedAt,
    retrievedAt: input.retrievedAt,
    fictional: false,
    snapshot: { file: fileName, sha256: hex(sha256(file)), entries: snapshot.entries.length },
    sources: [
      ...(input.ofac
        ? [
            {
              source: "OFAC-SDN",
              url: input.ofac.url,
              files: [hashed(input.ofac.sdn), ...(input.ofac.alt ? [hashed(input.ofac.alt)] : [])],
            },
          ]
        : []),
      ...(input.un ? [{ source: "UN", url: input.un.url, files: [hashed(input.un.file)] }] : []),
    ],
    termsOfUse: input.termsOfUse.trim(),
  });
  return {
    fileName,
    file,
    manifest,
    counts: { ofac: ofac.entries.length, un: un.length, aircraftLeftOut: ofac.aircraft },
  };
}
