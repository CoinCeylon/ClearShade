import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  AUDIT_TAGS_FILE,
  membersFile,
  readAuditTags,
  readMembers,
  recordMembers,
  recordProblems,
  RecordsError,
  type MemberFacts,
  type RecordsPlace,
} from "../src/lib/consortium-records.js";

/*
 * The consortium's records of its members (#27, items 3 and 4), in a temporary folder only.
 * TEST VALUES ONLY: a "tag" and a "leaf" here are 32 copies of one byte, not hashes of anything.
 */

const filled = (byte: number) => new Uint8Array(32).fill(byte);
const hex = (byte: number) => byte.toString(16).padStart(2, "0").repeat(32);

const facts = (party: string, tag: number, leaf: number, index: number): MemberFacts => ({
  party,
  auditTag: filled(tag),
  leaf: filled(leaf),
  index,
});
const THREE = [
  facts("bank-a", 0x1a, 0x2a, 0),
  facts("bank-b", 0x1b, 0x2b, 1),
  facts("bank-c", 0x1c, 0x2c, 2),
];

describe("the consortium's records of its members", () => {
  let root: string;
  let place: RecordsPlace;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "consortium-records-"));
    place = { root, isIgnored: (path) => path.startsWith(".keys/") };
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const file = (relative: string) => readFileSync(join(root, relative), "utf8");
  const put = (relative: string, content: string) => {
    mkdirSync(dirname(join(root, relative)), { recursive: true });
    writeFileSync(join(root, relative), content);
  };

  it("records each member's tag and its place in the tree, by party, readable by the owner only", () => {
    expect(recordMembers(place, "preview", THREE)).toEqual({
      tags: ["bank-a", "bank-b", "bank-c"],
      indexes: ["bank-a", "bank-b", "bank-c"],
    });
    expect(JSON.parse(file(AUDIT_TAGS_FILE))).toEqual({
      "bank-a": hex(0x1a),
      "bank-b": hex(0x1b),
      "bank-c": hex(0x1c),
    });
    expect(JSON.parse(file(".keys/consortium/members.json"))).toEqual({
      "bank-a": { leaf: hex(0x2a), index: 0 },
      "bank-b": { leaf: hex(0x2b), index: 1 },
      "bank-c": { leaf: hex(0x2c), index: 2 },
    });
    for (const relative of [AUDIT_TAGS_FILE, ".keys/consortium/members.json"])
      expect(statSync(join(root, relative)).mode & 0o777, relative).toBe(0o600);
    expect(statSync(join(root, ".keys/consortium")).mode & 0o777).toBe(0o700);
    // The member tree's indexes never sit beside the tags: one file each.
    expect(file(".keys/consortium/members.json")).not.toContain(hex(0x1a));
    expect(readAuditTags(root)).toEqual(JSON.parse(file(AUDIT_TAGS_FILE)));
    expect(readMembers(root, "preview")).toEqual(JSON.parse(file(".keys/consortium/members.json")));
  });

  it("recorded again, changes nothing: not a byte and not a time of change", () => {
    recordMembers(place, "preview", THREE);
    const before = [AUDIT_TAGS_FILE, membersFile("preview")].map((relative) => ({
      content: file(relative),
      changed: statSync(join(root, relative)).mtimeMs,
    }));
    expect(recordMembers(place, "preview", THREE)).toEqual({ tags: [], indexes: [] });
    expect(
      [AUDIT_TAGS_FILE, membersFile("preview")].map((relative) => ({
        content: file(relative),
        changed: statSync(join(root, relative)).mtimeMs,
      })),
    ).toEqual(before);
    // No temporary file is left behind either.
    expect(readdirSync(join(root, ".keys/consortium")).sort()).toEqual(["audit-tags.json", "members.json"]);
  });

  it("adds a new member beside the others, and keeps the tag of one that is no longer passed in", () => {
    recordMembers(place, "preview", THREE.slice(0, 2));
    expect(recordMembers(place, "preview", [THREE[2] ?? facts("bank-c", 0x1c, 0x2c, 2)])).toEqual({
      tags: ["bank-c"],
      indexes: ["bank-c"],
    });
    // A removed member's tag stays: its old claims must remain attributable.
    expect(Object.keys(readAuditTags(root)).sort()).toEqual(["bank-a", "bank-b", "bank-c"]);
    expect(Object.keys(readMembers(root, "preview")).sort()).toEqual(["bank-a", "bank-b", "bank-c"]);
  });

  it("follows the ledger when a bank was removed and added again at a new index", () => {
    recordMembers(place, "preview", THREE);
    expect(recordMembers(place, "preview", [facts("bank-a", 0x1a, 0x2a, 3)])).toEqual({
      tags: [],
      indexes: ["bank-a"],
    });
    expect(readMembers(root, "preview")["bank-a"]).toEqual({ leaf: hex(0x2a), index: 3 });
  });

  it("keeps each network's member tree in its own file, and the tags in one", () => {
    recordMembers(place, "undeployed", [facts("bank-a", 0x1a, 0x2a, 1)]);
    recordMembers(place, "preview", [facts("bank-a", 0x1a, 0x2a, 0)]);
    expect(membersFile("preview")).toBe(".keys/consortium/members.json");
    expect(membersFile("undeployed")).toBe(".keys/consortium/members-undeployed.json");
    expect(readMembers(root, "undeployed")["bank-a"]?.index).toBe(1);
    expect(readMembers(root, "preview")["bank-a"]?.index).toBe(0);
    expect(readAuditTags(root)).toEqual({ "bank-a": hex(0x1a) });
  });

  it("stops, and writes nothing, when a record is not what the member secret gives now", () => {
    recordMembers(place, "preview", THREE);
    const before = [file(AUDIT_TAGS_FILE), file(membersFile("preview"))];
    // Bank B's secret was replaced: another tag and another leaf.
    const changed = [
      THREE[0] ?? facts("bank-a", 0x1a, 0x2a, 0),
      facts("bank-b", 0x3b, 0x4b, 1),
      facts("bank-d", 0x1d, 0x2d, 3),
    ];

    expect(recordProblems(root, "preview", changed)).toEqual([
      `${AUDIT_TAGS_FILE} holds another audit tag for bank-b than its member secret gives`,
      `${membersFile("preview")} holds another leaf for bank-b than its member secret gives`,
    ]);
    let message = "";
    try {
      recordMembers(place, "preview", changed);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain("holds another audit tag for bank-b");
    expect(message).toContain("Nothing was written");
    // Neither tag is quoted, and bank D was not recorded.
    for (const secret of [hex(0x1b), hex(0x3b), hex(0x2b), hex(0x4b)]) expect(message).not.toContain(secret);
    expect([file(AUDIT_TAGS_FILE), file(membersFile("preview"))]).toEqual(before);
  });

  it("writes nothing where git would not ignore it", () => {
    expect(() => recordMembers({ root, isIgnored: () => false }, "preview", THREE)).toThrow(
      `${AUDIT_TAGS_FILE} is not git-ignored`,
    );
    expect(readdirSync(root)).toEqual([]);
  });

  it("refuses a file in another format by name, quoting nothing from it", () => {
    for (const [content, what] of [
      ["not json", "is not JSON"],
      ['["a list"]', "is not in the format of the consortium's records"],
      [`{"bank-a":"${"0g".repeat(32)}"}`, "is not in the format of the consortium's records"],
      [`{"Bank A":"${hex(0x1a)}"}`, "is not in the format of the consortium's records"],
    ] as const) {
      put(AUDIT_TAGS_FILE, content);
      let error: unknown;
      try {
        readAuditTags(root);
      } catch (caught) {
        error = caught;
      }
      expect(error).toBeInstanceOf(RecordsError);
      expect((error as RecordsError).message).toBe(`${AUDIT_TAGS_FILE} ${what}`);
      expect((error as RecordsError).file).toBe(AUDIT_TAGS_FILE);
    }
    put(membersFile("preview"), `{"bank-a":{"leaf":"${hex(0x2a)}","index":1024}}`);
    expect(() => readMembers(root, "preview")).toThrow(RecordsError);
    put(membersFile("preview"), `{"bank-a":{"leaf":"${hex(0x2a)}","index":0,"auditTag":"${hex(0x1a)}"}}`);
    expect(() => readMembers(root, "preview")).toThrow(RecordsError);
  });

  it("reads nothing as empty", () => {
    expect(readAuditTags(root)).toEqual({});
    expect(readMembers(root, "preview")).toEqual({});
  });
});
