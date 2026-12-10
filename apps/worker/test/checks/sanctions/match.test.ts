import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { SanctionsEntry, type SanctionsSnapshot } from "@clearshade/shared";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import {
  buildSanctionsList,
  DEFAULT_MATCH_THRESHOLD,
  type SanctionsList,
  bestScore,
  isPotentialMatch,
  nameScore,
  tokenSetSimilarity,
} from "../../../src/checks/sanctions/match.js";
import { MAX_NAME_LENGTH, normaliseName } from "../../../src/checks/sanctions/normalise.js";
import { SANCTIONS } from "../fixtures.js";

/* Every listed name here is made up. The list is the fictional snapshot kept with the worker. */
const ids = (name: string, vessel = false) =>
  SANCTIONS.screen(normaliseName(name, { vessel })).map((match) => match.id);

const snapshot = (entries: SanctionsEntry[]): SanctionsSnapshot => ({
  schema: "clearshade.sanctions-snapshot/v1",
  listsVersion: "2026-12-01",
  fictional: true,
  entries,
});
const entity = (id: string, ...names: string[]): SanctionsEntry => ({
  source: "UN",
  id,
  kind: "entity",
  names,
});

describe("token-set similarity", () => {
  const similarity = (a: string, b: string) =>
    tokenSetSimilarity(normaliseName(a).tokens, normaliseName(b).tokens);

  it("is 1 for the same words in any order", () => {
    expect(similarity("Sanctioned Star", "Star Sanctioned")).toBe(1);
    expect(similarity("EXAMPLOV, Ivan Testovich", "Ivan Testovich Examplov")).toBe(1);
  });

  it("is 1 when every word of the shorter name is in the longer one", () => {
    expect(similarity("Blacklisted Trading", "Blacklisted Trading Hamburg Branch")).toBe(1);
    expect(similarity("Blacklisted Trading Hamburg Branch", "Blacklisted Trading")).toBe(1);
  });

  it("is the share of the shorter name's words otherwise", () => {
    expect(similarity("Demo Ocean Line", "Ocean Shadow Logistics")).toBeCloseTo(1 / 3, 12);
    expect(similarity("Blacklisted Shipping", "Blacklisted Trading")).toBe(0.5);
    expect(similarity("Demo Tea Exporters", "Sanctioned Star")).toBe(0);
  });

  it("counts a repeated word once, and is 0 for a name with no words", () => {
    expect(similarity("Star Star Star", "Sanctioned Star")).toBe(1);
    expect(similarity("", "Sanctioned Star")).toBe(0);
    expect(similarity("—", "")).toBe(0);
  });
});

describe("the threshold", () => {
  it("is 0.92 by default", () => {
    expect(DEFAULT_MATCH_THRESHOLD).toBe(0.92);
    expect(SANCTIONS.threshold).toBe(0.92);
  });

  it("a score of 0.920 is a potential match and 0.919 is not", () => {
    expect(isPotentialMatch(0.92, 0.92)).toBe(true);
    expect(isPotentialMatch(0.919, 0.92)).toBe(false);
    expect(isPotentialMatch(0.9200001, 0.92)).toBe(true);
    expect(isPotentialMatch(0.9199999, 0.92)).toBe(false);
  });

  it("is applied to the score exactly: at the score a name matches, just above it the name does not", () => {
    const listed = "Placeholder Qwertyson";
    const written = "Placeholder Qwertysen";
    const score = nameScore(normaliseName(written), normaliseName(listed));
    expect(score).toBeGreaterThan(0.92);
    expect(score).toBeLessThan(1);
    const at = buildSanctionsList(snapshot([entity("T-1", listed)]), { threshold: score });
    const above = buildSanctionsList(snapshot([entity("T-1", listed)]), { threshold: score + 1e-9 });
    expect(at.screen(normaliseName(written)).map((match) => match.score)).toEqual([score]);
    expect(above.screen(normaliseName(written))).toEqual([]);
  });

  it("refuses a threshold that would switch matching off or flag everything", () => {
    for (const threshold of [1.01, 2, 0.49, 0, -1, Number.NaN, Number.POSITIVE_INFINITY])
      expect(
        () => buildSanctionsList(snapshot([entity("T-1", "Name")]), { threshold }),
        String(threshold),
      ).toThrow(RangeError);
    expect(buildSanctionsList(snapshot([entity("T-1", "Name")]), { threshold: 1 }).threshold).toBe(1);
    expect(buildSanctionsList(snapshot([entity("T-1", "Name")]), { threshold: 0.5 }).threshold).toBe(0.5);
  });
});

describe("a listed name, however it is written, is a potential match", () => {
  it.each([
    ["exactly as listed", "BLACKLISTED TRADING COMPANY LIMITED"],
    ["in another case", "blacklisted trading company limited"],
    ["without its legal form", "Blacklisted Trading"],
    ["with another legal form", "Blacklisted Trading GmbH"],
    ["with other punctuation", "Blacklisted-Trading, Co. (Ltd.)"],
    ["with its words in another order", "Trading Blacklisted"],
    ["with a space moved", "Black Listed Trading"],
    ["with no spaces", "BlacklistedTrading"],
    ["with every letter spaced out", "B L A C K L I S T E D   T R A D I N G"],
    ["with one word misspelt", "Blacklisted Tradng"],
    ["with every word misspelt", "Blakclisted Tradnig"],
    ["with a letter doubled and one dropped", "Blackklisted Tradin"],
    ["with words added after it", "Blacklisted Trading Hamburg Branch"],
    ["with words added before it", "The New Blacklisted Trading"],
    ["misspelt, with words added before and after it", "Messrs Blakclisted Tradnig Hamburg Branch Office"],
    ["with a space moved and words added around it", "The Black Listed Trading Group of Hamburg"],
    ["with diacritics added", "Bläcklistéd Trâding"],
    ["with full-width letters", "Ｂｌａｃｋｌｉｓｔｅｄ Ｔｒａｄｉｎｇ"],
    ["with a zero-width space inside a word", "Black\u200Blisted Trading"],
    ["with Cyrillic look-alike letters", "\u0412l\u0430\u0441klist\u0435d Tr\u0430ding"],
    ["by its alias", "Blacklisted Trading FZE"],
  ])("%s", (_, name) => {
    expect(ids(name)).toContain("TEST-SDN-0001");
  });

  it("a listed name with diacritics matches the same name written without them, and the reverse", () => {
    expect(ids("Xornqvist Facade Handel")).toEqual(["TEST-SDN-0005"]);
    expect(ids("XÖRNQVIST FAÇADE HANDEL GMBH")).toEqual(["TEST-SDN-0005"]);
  });

  it("a person is found whichever way round the names are written", () => {
    for (const name of [
      "Ivan Testovich Examplov",
      "EXAMPLOV Ivan",
      "Examplov, I. Testovich",
      "Ivan Examplov",
    ])
      expect(ids(name), name).toEqual(["TEST-SDN-0002"]);
  });

  it("a vessel is found with or without its prefix", () => {
    for (const name of [
      "MV Sanctioned Star",
      "M/V SANCTIONED STAR",
      "Sanctioned Star",
      "MT Sanctionned Star",
    ])
      expect(ids(name, true), name).toEqual(["TEST-SDN-0003"]);
    expect(ids("Grey Heron Seven", true)).toEqual(["TEST-UN-0003"]);
  });

  it("gives the entry, the listed name that matched, and the score", () => {
    expect(SANCTIONS.screen(normaliseName("FFO Holdings"))).toEqual([
      { source: "UN", id: "TEST-UN-0001", kind: "entity", listedName: "FFO Holdings", score: 1, by: "name" },
    ]);
    const [match] = SANCTIONS.screen(normaliseName("Placeholder Qwertysen"));
    expect(match).toMatchObject({ source: "UN", id: "TEST-UN-0002", listedName: "Placeholder Qwertyson" });
    expect(match?.score).toBeCloseTo(0.981, 3);
  });

  it("reports an entry once, by its best name, and several entries best first in a fixed order", () => {
    const list = buildSanctionsList(
      snapshot([
        entity("T-2", "Qwertyson Holdings", "Qwertyson"),
        entity("T-1", "Qwertyson"),
        entity("T-3", "Qwertysen Shipping"),
      ]),
    );
    const found = list.screen(normaliseName("Qwertyson Shipping"));
    expect(found.map((match) => [match.id, match.listedName])).toEqual([
      ["T-1", "Qwertyson"],
      ["T-2", "Qwertyson"],
      ["T-3", "Qwertysen Shipping"],
    ]);
    expect(list.screen(normaliseName("Qwertyson Shipping"))).toEqual(found);
  });
});

describe("a name that is not on the list is not a match", () => {
  it.each([
    "Demo Tea Exporters (Pvt) Ltd",
    "Demo Importer GmbH",
    "Bank C",
    "Demo Ocean Line",
    "Demo Voyager",
    "Ocean Line",
    "Trading Standards Office",
    "Star Logistics",
    "",
    "—",
  ])("%j", (name) => {
    expect(ids(name)).toEqual([]);
  });

  it("a one-word name that is a whole word of a listed name is a potential match: a person decides", () => {
    // The price of finding a listed name inside a longer one. Short names are weak evidence either way.
    expect(ids("Ivan")).toEqual(["TEST-SDN-0002"]);
    expect(ids("Star", true)).toEqual(["TEST-SDN-0003"]);
  });

  it("a word that is only similar to a one-word listed name, inside a longer name, is not a match", () => {
    const list = buildSanctionsList(snapshot([entity("T-1", "Qwertyson")]));
    expect(list.screen(normaliseName("Qwertysen Shipping Hamburg")).map((match) => match.id)).toEqual([]);
    // The exact word is, and so is the similar word standing alone.
    expect(list.screen(normaliseName("Qwertyson Shipping Hamburg")).map((match) => match.id)).toEqual([
      "T-1",
    ]);
    expect(list.screen(normaliseName("Qwertysen")).map((match) => match.id)).toEqual(["T-1"]);
  });

  it("sharing one common word with a listed name is not enough", () => {
    // "Ocean Shadow Logistics S.A." is listed; these share OCEAN or LOGISTICS only.
    expect(ids("Demo Ocean Line")).toEqual([]);
    expect(ids("Harbour Logistics Hamburg")).toEqual([]);
  });
});

describe("scoring with a floor", () => {
  it("skips only what cannot reach the floor: every score at or above it is the same as without", () => {
    const texts = [
      "Blacklisted Trading",
      "Blakclisted Tradnig",
      "Black Listed Trading Group",
      "Trading Blacklisted",
      "Sanctioned Star",
      "Sanction Star",
      "Star",
      "Placeholder Qwertysen",
      "Placeholder Qwertyson",
      "Demo Importer",
      "Demo Exporter",
      "Bank C",
      "Bank B",
      "Xornqvist Facade Handel",
      "Ocean Shadow Logistics",
      "A",
      "AB",
      "Messrs Blakclisted Tradnig Hamburg Branch Office",
    ].map((text) => normaliseName(text));
    let skipped = 0;
    for (const a of texts)
      for (const b of texts)
        for (const floor of [0.5, 0.8, 0.92, 1]) {
          const exact = bestScore(a, b);
          const fast = bestScore(a, b, floor);
          expect(fast).toBeLessThanOrEqual(exact);
          if (exact >= floor) expect(fast, `${a.spaced} | ${b.spaced} | ${floor}`).toBe(exact);
          if (fast < exact) skipped += 1;
        }
    // And it does skip: otherwise this test shows nothing.
    expect(skipped).toBeGreaterThan(100);
  });
});

describe("the lists version a list reports", () => {
  it("is the snapshot's date, marked when the list is a fictional one", () => {
    expect(SANCTIONS.listsVersion).toBe("fictional-2026-12-01");
    expect(SANCTIONS.snapshotDate).toBe("2026-12-01");
    expect(buildSanctionsList(snapshot([entity("T-1", "Name")])).listsVersion).toBe("fictional-2026-12-01");
    const real = buildSanctionsList({ ...snapshot([entity("T-1", "Name")]), fictional: false });
    expect(real.listsVersion).toBe("2026-12-01");
    expect(real.fictional).toBe(false);
  });
});

describe("IMO numbers", () => {
  it("an exact IMO number is a match whatever the vessel is called", () => {
    expect(SANCTIONS.screenImo("9999999")).toEqual([
      {
        source: "OFAC-SDN",
        id: "TEST-SDN-0003",
        kind: "vessel",
        listedName: "SANCTIONED STAR",
        score: 1,
        by: "imo",
      },
    ]);
    expect(SANCTIONS.screenImo("9999998").map((match) => match.id)).toEqual(["TEST-UN-0003"]);
  });

  it("any other number is not", () => {
    for (const imo of ["9999997", "999999", "99999999", "", "constructor", "__proto__"])
      expect(SANCTIONS.screenImo(imo), imo).toEqual([]);
  });
});

describe("listed names inside longer text", () => {
  const inWords = (text: string) =>
    SANCTIONS.screenWords(normaliseName(text).tokens).map((match) => match.id);

  it("finds a listed name whose words are all in the text", () => {
    expect(inWords("Seller: Colombo Traders, agents for Blacklisted Trading Co, Colombo")).toEqual([
      "TEST-SDN-0001",
    ]);
    expect(inWords("Star of the sea, formerly sanctioned")).toEqual(["TEST-SDN-0003"]);
  });

  it("finds nothing when only some of a listed name's words are there", () => {
    expect(inWords("Seller: Demo Tea Exporters (Pvt) Ltd, Colombo")).toEqual([]);
    expect(inWords("Blacklisted goods are not shipped by Demo Ocean Line")).toEqual([]);
    expect(inWords("")).toEqual([]);
  });
});

describe("hostile names", () => {
  it("words that are also properties of every object are just words", () => {
    for (const name of ["constructor", "__proto__", "toString hasOwnProperty", "valueOf"])
      expect(ids(name)).toEqual([]);
    const list = buildSanctionsList(snapshot([entity("T-1", "Constructor ToString")]));
    expect(list.screen(normaliseName("tostring constructor")).map((match) => match.id)).toEqual(["T-1"]);
  });

  it("a very long listed name with one letter repeated hundreds of times is still compared exactly", () => {
    const list = buildSanctionsList(snapshot([entity("T-1", "A".repeat(300))]));
    expect(list.screen(normaliseName("A".repeat(299))).map((match) => match.id)).toEqual(["T-1"]);
    expect(list.screen(normaliseName("B".repeat(299)))).toEqual([]);
  });

  it("a listed name longer than any name read from a document is still compared with one", () => {
    // A name from a document is screened up to MAX_NAME_LENGTH characters; the snapshot allows a listed
    // name of 500. Here one letter stands more than 255 times in the listed name, so a count of
    // characters kept in 8 bits would start again from 0 and the name would be passed over unscored.
    const longest = "A".repeat(MAX_NAME_LENGTH);
    expect(normaliseName(longest).spaced).toHaveLength(MAX_NAME_LENGTH);
    for (const length of [256, 257, 300]) {
      const list = buildSanctionsList(snapshot([entity("T-1", "A".repeat(length))]));
      const found = list.screen(normaliseName(longest));
      expect(
        found.map((match) => match.id),
        String(length),
      ).toEqual(["T-1"]);
      // Jaro for one string inside a longer one of the same letter, then the boost for four shared letters.
      const jaroOf = (2 + MAX_NAME_LENGTH / length) / 3;
      expect(found[0]?.score).toBeCloseTo(jaroOf + 0.4 * (1 - jaroOf), 12);
    }
    // 334 letters is where the lengths alone put the score under the threshold.
    const tooLong = buildSanctionsList(snapshot([entity("T-1", "A".repeat(334))]));
    expect(tooLong.screen(normaliseName(longest))).toEqual([]);
  });

  it("counts the letters of the longest name a snapshot may hold, however it is written", () => {
    expect(SanctionsEntry.safeParse(entity("T-1", "A".repeat(500))).success).toBe(true);
    expect(SanctionsEntry.safeParse(entity("T-1", "A".repeat(501))).success).toBe(false);
    // At the lowest threshold a name of 200 letters is alike enough to one of 500 of the same letter.
    const list = buildSanctionsList(snapshot([entity("T-1", "A".repeat(500))]), { threshold: 0.5 });
    const [match, ...others] = list.screen(normaliseName("A".repeat(MAX_NAME_LENGTH)));
    expect(match?.score).toBeCloseTo(0.8 + 0.4 * (1 - 0.8), 12);
    expect(others).toEqual([]);
    // The character that grows most when it is normalised: 500 of it are far fewer than 65,536 letters.
    const grown = normaliseName("\uFDFA".repeat(500));
    expect(grown.joined.length).toBeGreaterThan(5000);
    expect(grown.joined.length).toBeLessThan(65_536);
    const wide = buildSanctionsList(snapshot([entity("T-2", "\uFDFA".repeat(500))]), { threshold: 0.5 });
    expect(wide.screen(grown).map((match) => [match.id, match.score])).toEqual([["T-2", 1]]);
  });

  it("an entry whose names have no letters or digits is never matched", () => {
    const list = buildSanctionsList(snapshot([entity("T-1", "—", "...")]));
    expect(list.screen(normaliseName("—"))).toEqual([]);
    expect(list.screen(normaliseName(""))).toEqual([]);
    expect(list.screenWords([])).toEqual([]);
  });
});

describe("screening is local and fast", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("makes no network call: it still works with fetch gone", () => {
    const calls: unknown[] = [];
    vi.stubGlobal("fetch", (...args: unknown[]) => {
      calls.push(args);
      throw new Error("the network is disabled");
    });
    expect(ids("Blacklisted Trading")).toEqual(["TEST-SDN-0001"]);
    expect(ids("Demo Importer GmbH")).toEqual([]);
    expect(calls).toEqual([]);
  });

  it("no file of the sanctions code names a network module or calls fetch", () => {
    const folder = fileURLToPath(new URL("../../../src/checks/sanctions/", import.meta.url));
    const files = readdirSync(folder).filter((name) => name.endsWith(".ts"));
    expect(files.sort()).toEqual(["match.ts", "normalise.ts", "r12.ts", "snapshot.ts"]);
    for (const file of files) {
      const source = readFileSync(`${folder}${file}`, "utf8");
      expect(source, file).not.toMatch(
        /node:(http|https|http2|net|tls|dgram|dns)|\bfetch\s*\(|XMLHttpRequest|WebSocket/,
      );
    }
  });

  describe("against a list as large as a real one", () => {
    // Syllables, not names: the list only has to be as large as a real one.
    const syllables = [
      "ZA",
      "QUO",
      "VEX",
      "MIR",
      "TOL",
      "BRU",
      "KEP",
      "DAX",
      "FEN",
      "GOR",
      "HUL",
      "JIV",
      "LOM",
      "NUP",
      "PYX",
      "RAZ",
    ];
    const word = (n: number) =>
      `${syllables[n % 16]}${syllables[(n >> 4) % 16]}${syllables[(n >> 8) % 16]}${syllables[(n >> 12) % 16]}`;
    let list: SanctionsList;

    // Indexing 40,000 names happens once, when the worker starts. It is the set-up here, not what is measured.
    beforeAll(() => {
      const entries = Array.from({ length: 20_000 }, (_, i) =>
        entity(`GEN-${i}`, `${word(i)} ${word(i * 7 + 3)} TRADING`, `${word(i * 13 + 5)} ${word(i)}`),
      );
      list = buildSanctionsList(snapshot(entries));
      // The CI runner is several times slower than a laptop, so the set-up gets room of its own.
    }, 60_000);

    it("screens 10 names against 40,000 made-up names in seconds of processor time at most", () => {
      expect(list.entries).toBe(20_000);
      const names = [
        "Demo Tea Exporters (Pvt) Ltd",
        "Demo Importer GmbH",
        "Bank C",
        "Demo Ocean Line",
        "Demo Voyager",
        "Harbour Trading Hamburg",
        "General Trading Company",
        `${word(4242)} ${word(4242 * 7 + 3)} Trading`,
        `${word(77)} Shipping`,
        "Zaquovexmir Tolbrukep Trading",
      ].map((name) => normaliseName(name));
      // Processor time of this test's own process, not the clock: a busy machine does not change it.
      const before = process.cpuUsage();
      const found = names.map((name) => list.screen(name));
      const used = process.cpuUsage(before);
      expect(found[7]?.map((match) => match.id)).toContain("GEN-4242");
      expect(found[0]).toEqual([]);
      // Three of the names share the word TRADING with all 20,000 entries, so 60,000 names are scored.
      // 0.1 to 0.3 seconds on a laptop and 2.3 seconds on the CI runner, whose processor is slower: the
      // limit only catches a matcher that has become many times slower.
      expect((used.user + used.system) / 1000).toBeLessThan(10_000);
    }, 60_000);
  });
});
