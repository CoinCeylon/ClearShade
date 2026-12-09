import { describe, expect, it } from "vitest";

import {
  datumFile,
  datumOf,
  diffRegistry,
  draftFrom,
  draftProblems,
  keepsRegistryRules,
  warningsOf,
  type Draft,
} from "@/lib/admin/registry-draft";
import type { RegistryDatum } from "@/lib/chain/registry-datum";

import { ADMIN_1, ADMIN_2, ADMIN_3, NEW_KEY, registry } from "./admin-fixtures";
import * as f from "./chain-fixtures";

/*
 * The draft of a registry change, held against the rules of the `registry` validator
 * (`datum_valid` in registry_rules.ak, tested in contracts/cardano/lib/clearshade/tests/registry.ak)
 * and the two rules the platform adds (issue #57).
 */

const OTHER_KEY = "9c".repeat(28);
const newKey = (key: string) => ({ key, existing: false, removed: false });
const draft = (change: (draft: Draft) => void = () => undefined): Draft => {
  const made = draftFrom(registry());
  change(made);
  return made;
};
const codes = (datum: RegistryDatum) => datum.carriers.map((carrier) => carrier.code);

describe("a draft made from the registry", () => {
  it("starts as the registry, with nothing wrong and nothing changed", () => {
    const made = draft();
    expect(made.carriers).toEqual([{ key: f.CARRIER, code: "DEMO", existing: true, removed: false }]);
    expect(made.banks.map((row) => row.key)).toEqual([f.LENDER, f.BANK_C]);
    expect(made.admins.every((row) => row.existing && !row.removed)).toBe(true);
    expect(made.threshold).toBe("2");
    expect(draftProblems(made)).toEqual({});
    expect(datumOf(made, 1)).toEqual(registry());
    expect(diffRegistry(registry(), datumOf(made, 1)).empty).toBe(true);
  });

  it("writes a carrier code that is not plain text as its bytes, which the rules then refuse", () => {
    const odd = registry({ carriers: [{ key: f.CARRIER, codeHex: "00ff", code: null }] });
    const made = draftFrom(odd);
    expect(made.carriers[0]?.code).toBe("0x00ff");
    expect(draftProblems(made)).toHaveProperty(["carriers.0.code"]);
  });
});

describe("the threshold", () => {
  it.each(["1", "2", "3", " 3 "])("accepts %j with three admins", (threshold) => {
    expect(draftProblems(draft((d) => (d.threshold = threshold)))).toEqual({});
  });

  it("refuses 0", () => {
    expect(draftProblems(draft((d) => (d.threshold = "0"))).threshold).toBe(
      "The threshold must be at least 1.",
    );
  });

  it("refuses more than the number of admins", () => {
    expect(draftProblems(draft((d) => (d.threshold = "4"))).threshold).toBe(
      "The threshold is 4, but there are only 3 admins.",
    );
  });

  it("counts only the admins that stay", () => {
    const made = draft((d) => {
      d.admins[0]!.removed = true;
      d.admins[1]!.removed = true;
    });
    expect(draftProblems(made).threshold).toBe("The threshold is 2, but there is only 1 admin.");
    made.threshold = "1";
    expect(draftProblems(made)).toEqual({});
  });

  it("counts an admin that is added", () => {
    const made = draft((d) => {
      d.admins.push(newKey(NEW_KEY));
      d.threshold = "4";
    });
    expect(draftProblems(made)).toEqual({});
  });

  it.each(["", "two", "1.5", "-1", "2e0", "1 2", "0x2", "1234567890"])(
    "refuses %j: not a whole number",
    (text) => {
      expect(draftProblems(draft((d) => (d.threshold = text))).threshold).toBe(
        "The threshold is a whole number.",
      );
    },
  );
});

describe("key hashes", () => {
  it.each([
    ["too short", "ab".repeat(27)],
    ["too long", "ab".repeat(29)],
    ["not hexadecimal", "zz".repeat(28)],
    ["empty", ""],
    ["an address", "addr_test1vqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq"],
  ])("refuses a bank key that is %s", (_, key) => {
    expect(draftProblems(draft((d) => d.banks.push(newKey(key))))).toEqual({
      "banks.2": "A key hash is 56 hexadecimal characters (28 bytes).",
    });
  });

  it("takes a key in capitals or with spaces around it, and stores it clean", () => {
    const made = draft((d) => d.banks.push(newKey(`  ${NEW_KEY.toUpperCase()}\n`)));
    expect(draftProblems(made)).toEqual({});
    expect(datumOf(made, 1).banks).toEqual([f.LENDER, f.BANK_C, NEW_KEY]);
  });

  it.each([
    ["banks", "banks.2", f.LENDER, "This key is already among the banks."],
    ["admins", "admins.3", ADMIN_2, "This key is already among the admins."],
  ] as const)("refuses the same key twice among the %s", (list, field, key, message) => {
    expect(draftProblems(draft((d) => d[list].push(newKey(key))))).toEqual({ [field]: message });
  });

  it("refuses the same key twice among the carriers, whatever the case it is typed in", () => {
    const made = draft((d) => d.carriers.push({ ...newKey(f.CARRIER.toUpperCase()), code: "TWO" }));
    expect(draftProblems(made)).toEqual({ "carriers.1.key": "This key is already among the carriers." });
  });

  it("lets one key be a bank and an admin: the validator keeps each list apart", () => {
    expect(draftProblems(draft((d) => d.banks.push(newKey(ADMIN_1))))).toEqual({});
  });

  it("lets a removed key be added again, and ignores what is wrong with a removed row", () => {
    const made = draft((d) => {
      d.banks[0]!.removed = true;
      d.banks.push(newKey(f.LENDER));
    });
    expect(draftProblems(made)).toEqual({});
    expect(datumOf(made, 1).banks).toEqual([f.BANK_C, f.LENDER]);
  });

  it("marks the later of two rows that hold the same key", () => {
    const made = draft((d) => d.admins.push(newKey(OTHER_KEY), newKey(OTHER_KEY)));
    made.threshold = "2";
    expect(Object.keys(draftProblems(made))).toEqual(["admins.4"]);
  });
});

describe("carrier codes", () => {
  const withCarrier = (code: string, key = NEW_KEY) =>
    draft((d) => d.carriers.push({ ...newKey(key), code }));

  it.each(["A", "SOLU", "MAEU2", "ABCDEFGHIJKLMNOP", "007"])("accepts %j", (code) => {
    expect(draftProblems(withCarrier(code))).toEqual({});
  });

  it.each([
    ["lower case", "solu"],
    ["mixed case", "Solu"],
    ["empty", ""],
    ["seventeen characters", "ABCDEFGHIJKLMNOPQ"],
    ["a space inside", "SO LU"],
    ["a hyphen", "SO-LU"],
    ["not ASCII", "SÖLU"],
  ])("refuses a code that is %s", (_, code) => {
    expect(draftProblems(withCarrier(code))).toEqual({
      "carriers.1.code": "A carrier code is 1 to 16 upper-case letters or digits.",
    });
  });

  it("refuses a code another carrier has", () => {
    expect(draftProblems(withCarrier("DEMO"))).toEqual({
      "carriers.1.code": "Another carrier already has this code.",
    });
  });

  it("lets a code be reused once its carrier is removed", () => {
    const made = withCarrier("DEMO");
    made.carriers[0]!.removed = true;
    expect(draftProblems(made)).toEqual({});
    expect(codes(datumOf(made, 1))).toEqual(["DEMO"]);
  });

  it("reports a bad key and a bad code of one row together", () => {
    expect(Object.keys(draftProblems(withCarrier("x", "12")))).toEqual(["carriers.1.key", "carriers.1.code"]);
  });

  it("stores the code as its bytes, trimmed", () => {
    const [, added] = datumOf(withCarrier(" NEW1 "), 1).carriers;
    expect(added).toEqual({ key: NEW_KEY, codeHex: "4e455731", code: "NEW1" });
  });
});

describe("the datum a draft asks for", () => {
  it("keeps the version it is given and leaves out what was removed", () => {
    const made = draft((d) => {
      d.carriers[0]!.removed = true;
      d.banks[1]!.removed = true;
      d.admins[2]!.removed = true;
    });
    expect(datumOf(made, 1)).toEqual({
      version: 1,
      carriers: [],
      banks: [f.LENDER],
      admins: [ADMIN_1, ADMIN_2],
      threshold: 2,
    });
  });

  it("is written for the registry script as { version, carriers: [{ keyHash, code }], banks, admins, threshold }", () => {
    expect(datumFile(registry())).toEqual({
      version: 1,
      carriers: [{ keyHash: f.CARRIER, code: "DEMO" }],
      banks: [f.LENDER, f.BANK_C],
      admins: [ADMIN_1, ADMIN_2, ADMIN_3],
      threshold: 2,
    });
    // Exactly these fields: the script reads the file strictly.
    expect(Object.keys(datumFile(registry()))).toEqual([
      "version",
      "carriers",
      "banks",
      "admins",
      "threshold",
    ]);
    expect(Object.keys(datumFile(registry()).carriers[0]!)).toEqual(["keyHash", "code"]);
  });

  it("does not hand out the registry's own lists", () => {
    const datum = registry();
    const file = datumFile(datum);
    file.banks.push(NEW_KEY);
    file.admins.pop();
    expect(datum).toEqual(registry());
  });
});

describe("the rules a datum must keep", () => {
  const change = (patch: Partial<RegistryDatum>) => keepsRegistryRules(registry(patch));

  it("passes the registry, an empty list of carriers, and an empty list of banks", () => {
    expect(change({})).toBe(true);
    expect(change({ carriers: [], banks: [] })).toBe(true);
    expect(change({ threshold: 1 })).toBe(true);
    expect(change({ threshold: 3 })).toBe(true);
  });

  it.each([
    ["a threshold of 0", { threshold: 0 }],
    ["a threshold above the admins", { threshold: 4 }],
    ["a threshold that is not whole", { threshold: 1.5 }],
    ["no admin", { admins: [], threshold: 0 }],
    ["an admin twice", { admins: [ADMIN_1, ADMIN_1, ADMIN_2] }],
    ["a bank twice", { banks: [f.LENDER, f.LENDER] }],
    ["an admin key of the wrong length", { admins: [ADMIN_1, ADMIN_2, "ab".repeat(27)] }],
    ["a bank key in capitals", { banks: [f.LENDER.toUpperCase()] }],
    [
      "a carrier key twice",
      {
        carriers: [
          { key: f.CARRIER, codeHex: "41", code: "A" },
          { key: f.CARRIER, codeHex: "42", code: "B" },
        ],
      },
    ],
    [
      "a carrier code twice",
      {
        carriers: [
          { key: f.CARRIER, codeHex: "41", code: "A" },
          { key: NEW_KEY, codeHex: "41", code: "A" },
        ],
      },
    ],
    ["a carrier key of the wrong length", { carriers: [{ key: "ab", codeHex: "41", code: "A" }] }],
    ["a carrier code in lower case", { carriers: [{ key: f.CARRIER, codeHex: "61", code: "a" }] }],
    ["a carrier code that is not text", { carriers: [{ key: f.CARRIER, codeHex: "00", code: null }] }],
    ["an empty carrier code", { carriers: [{ key: f.CARRIER, codeHex: "", code: null }] }],
  ] as [string, Partial<RegistryDatum>][])("refuses %s", (_, patch) => {
    expect(change(patch)).toBe(false);
  });
});

describe("what a change does", () => {
  const diffOf = (next: RegistryDatum) => diffRegistry(registry(), next);
  const warningCodes = (next: RegistryDatum) => warningsOf(next, diffOf(next)).map((warning) => warning.code);
  const NEW_CARRIER = { key: NEW_KEY, codeHex: "4e455731", code: "NEW1" };

  it("lists what is added, removed and changed, and nothing else", () => {
    const next = registry({
      carriers: [{ key: f.CARRIER, codeHex: "534f4c55", code: "SOLU" }, NEW_CARRIER],
      banks: [f.BANK_C, NEW_KEY],
      admins: [ADMIN_1, ADMIN_3, OTHER_KEY],
      threshold: 3,
    });
    expect(diffOf(next)).toEqual({
      carriers: {
        added: [{ key: NEW_KEY, code: "NEW1" }],
        removed: [],
        recoded: [{ key: f.CARRIER, from: "DEMO", to: "SOLU" }],
      },
      banks: { added: [NEW_KEY], removed: [f.LENDER] },
      admins: { added: [OTHER_KEY], removed: [ADMIN_2] },
      threshold: { from: 2, to: 3 },
      empty: false,
    });
  });

  it("does not take another order for a change", () => {
    const next = registry({ banks: [f.BANK_C, f.LENDER], admins: [ADMIN_3, ADMIN_1, ADMIN_2] });
    expect(diffOf(next).empty).toBe(true);
    expect(warningCodes(next)).toEqual([]);
  });

  it.each([
    ["a carrier added", { carriers: [...registry().carriers, NEW_CARRIER] }],
    ["a carrier removed", { carriers: [] }],
    ["a carrier under another code", { carriers: [{ key: f.CARRIER, codeHex: "42", code: "B" }] }],
    ["a bank added", { banks: [...registry().banks, NEW_KEY] }],
    ["a bank removed", { banks: [f.LENDER] }],
    ["an admin added", { admins: [...registry().admins, NEW_KEY] }],
    ["an admin removed", { admins: [ADMIN_1, ADMIN_2] }],
    ["another threshold", { threshold: 3 }],
  ] as [string, Partial<RegistryDatum>][])("sees %s as a change", (_, patch) => {
    expect(diffOf(registry(patch)).empty).toBe(false);
  });

  it("shows a code that is not text as its bytes", () => {
    const next = registry({ carriers: [{ key: f.CARRIER, codeHex: "00ff", code: null }] });
    expect(diffOf(next).carriers.recoded).toEqual([{ key: f.CARRIER, from: "DEMO", to: "0x00ff" }]);
  });

  it("warns that a removed carrier issues no new title while its titles stay valid", () => {
    const next = registry({ carriers: [] });
    const [warning] = warningsOf(next, diffOf(next));
    expect(warning?.code).toBe("carrier-removed");
    expect(warning?.message).toMatch(/can issue no new title/);
    expect(warning?.message).toMatch(/Titles already issued stay valid/);
  });

  it("warns that a removed bank mints no tUSD-D and blocks a release that names it as the buyer's bank", () => {
    const next = registry({ banks: [f.LENDER] });
    const [warning] = warningsOf(next, diffOf(next));
    expect(warning?.code).toBe("bank-removed");
    expect(warning?.message).toMatch(/^The removed bank can mint no more tUSD-D/);
    expect(warning?.message).toMatch(/names it as the buyer’s bank can no longer be released/);
  });

  it("speaks of several when several are removed", () => {
    const next = registry({ banks: [], admins: [ADMIN_1], threshold: 1 });
    const messages = warningsOf(next, diffOf(next)).map((warning) => warning.message);
    expect(messages.some((message) => message.startsWith("The removed banks can mint"))).toBe(true);
    expect(messages.some((message) => message.includes("names one of them as the buyer’s bank"))).toBe(true);
    expect(messages.some((message) => message.startsWith("The removed admin keys can sign"))).toBe(true);
  });

  it("warns that a lower threshold weakens governance, and not when it is raised", () => {
    const lower = registry({ threshold: 1 });
    const [warning] = warningsOf(lower, diffOf(lower));
    expect(warning?.code).toBe("threshold-lowered");
    expect(warning?.message).toMatch(/1 instead of 2/);
    expect(warning?.message).toMatch(/weakens/);
    expect(warningCodes(registry({ threshold: 3 }))).not.toContain("threshold-lowered");
  });

  it("warns when every admin must sign from now on, and not when that was so already", () => {
    expect(warningCodes(registry({ threshold: 3 }))).toEqual(["threshold-all"]);
    // Removing an admin leaves two of two.
    expect(warningCodes(registry({ admins: [ADMIN_1, ADMIN_2] }))).toEqual([
      "threshold-all",
      "admin-removed",
    ]);
    // A single admin has always had to sign: nothing to lose that was not already at stake.
    expect(warningCodes(registry({ admins: [ADMIN_1], threshold: 1 }))).not.toContain("threshold-all");

    // Three of three already, and only a bank changes.
    const all = registry({ threshold: 3 });
    const next = registry({ threshold: 3, banks: [f.LENDER] });
    expect(warningsOf(next, diffRegistry(all, next)).map((warning) => warning.code)).toEqual([
      "bank-removed",
    ]);
  });

  it("warns about a changed carrier code, a removed admin and a new admin", () => {
    expect(warningCodes(registry({ carriers: [{ key: f.CARRIER, codeHex: "42", code: "B" }] }))).toEqual([
      "carrier-recoded",
    ]);
    expect(warningCodes(registry({ admins: [ADMIN_1, ADMIN_2, NEW_KEY] }))).toEqual([
      "admin-removed",
      "admin-added",
    ]);
  });

  it("has nothing to warn of when a carrier or a bank is added", () => {
    expect(warningCodes(registry({ carriers: [...registry().carriers, NEW_CARRIER] }))).toEqual([]);
    expect(warningCodes(registry({ banks: [...registry().banks, NEW_KEY] }))).toEqual([]);
  });
});
