import { describe, expect, it } from "vitest";

import {
  defectTermsIn,
  formatDay,
  formatMoney,
  formatPercent,
  isWellFormed,
  minorDigits,
  minorUnits,
  normaliseCurrency,
  normalisePartyName,
  parseDecimal,
  parseInteger,
  parseIsoDate,
  parsePercent,
  parseQuantity,
  partyKey,
  portParts,
  samePort,
  show,
  significantWords,
  textKey,
  toWellFormed,
  unitKey,
  utcDateOf,
  vesselKey,
  withinTolerance,
  words,
} from "../../src/checks/normalise.js";

describe("words", () => {
  it("upper-cases and splits at anything that is not a letter, mark or digit", () => {
    expect(words("Demo Tea Exporters (Pvt) Ltd., Colombo-03")).toEqual([
      "DEMO",
      "TEA",
      "EXPORTERS",
      "PVT",
      "LTD",
      "COLOMBO",
      "03",
    ]);
  });

  it("applies NFKC: full-width letters, ligatures and no-break spaces", () => {
    expect(words("ＤＥＭＯ\u00A0ﬁrm")).toEqual(["DEMO", "FIRM"]);
  });

  it("splits at control, format and zero-width characters", () => {
    expect(words("DEMO\u200BTEA\u0000X\u202EY\uFEFFZ")).toEqual(["DEMO", "TEA", "X", "Y", "Z"]);
  });

  it("keeps letters of every script, and keeps them apart", () => {
    expect(words("Тест 测试 δοκιμή")).toEqual(["ТЕСТ", "测试", "ΔΟΚΙΜΉ"]);
    expect(words("O")).not.toEqual(words("\u041E"));
  });

  it("gives nothing for text with no letter or digit", () => {
    expect(words("")).toEqual([]);
    expect(words(" \t\n—…!?()[]{}")).toEqual([]);
  });
});

describe("party names", () => {
  it.each([
    ["Demo Tea Exporters (Pvt) Ltd.", "DEMO TEA EXPORTERS PVT LTD"],
    ["DEMO TEA EXPORTERS PRIVATE LIMITED", "DEMO TEA EXPORTERS PVT LTD"],
    ["demo importer gmbh", "DEMO IMPORTER GMBH"],
    ["Demo Importer Gesellschaft mit beschränkter Haftung", "DEMO IMPORTER GMBH"],
    ["Demo Importer Gesellschaft mit beschraenkter Haftung", "DEMO IMPORTER GMBH"],
    ["  Demo\tImporter,  GmbH  ", "DEMO IMPORTER GMBH"],
  ])("normalises %j to %j", (name, expected) => {
    expect(normalisePartyName(name)).toBe(expected);
  });

  it("is idempotent", () => {
    for (const name of [
      "Demo Tea Exporters (Private) Limited",
      "A.B.C. Trading G.m.b.H.",
      "Ünïcödé Ｌｔｄ",
    ]) {
      const once = normalisePartyName(name) ?? "";
      expect(normalisePartyName(once)).toBe(once);
    }
  });

  it("compares without spacing, so dotted and joined spellings are one party", () => {
    expect(partyKey("A.B.C. Trading (Pvt) Ltd.")).toBe(partyKey("ABC TRADING PRIVATE LIMITED"));
    expect(partyKey("Demo Importer G.m.b.H.")).toBe(partyKey("DEMO IMPORTER GMBH"));
    expect(partyKey("Demo-Tea Exporters")).toBe(partyKey("Demo Tea Exporters"));
  });

  it("keeps different parties different", () => {
    expect(partyKey("Demo Importer GmbH")).not.toBe(partyKey("Demo Importer AG"));
    expect(partyKey("Demo Importer GmbH")).not.toBe(partyKey("Demo Importers GmbH"));
    expect(partyKey("Bank C")).not.toBe(partyKey("Bank B"));
  });

  it("does not unify beyond the listed suffixes", () => {
    expect(partyKey("Demo Co")).not.toBe(partyKey("Demo Company"));
    expect(partyKey("Demo Inc")).not.toBe(partyKey("Demo Incorporated"));
  });

  it("does not read a property of Object as a suffix", () => {
    expect(normalisePartyName("constructor toString __proto__ hasOwnProperty")).toBe(
      "CONSTRUCTOR TOSTRING PROTO HASOWNPROPERTY",
    );
  });

  it("gives undefined when nothing is left", () => {
    expect(normalisePartyName("")).toBeUndefined();
    expect(partyKey("(—)")).toBeUndefined();
    expect(textKey("...")).toBeUndefined();
  });
});

describe("ports", () => {
  it("splits at commas and brackets", () => {
    expect(portParts("Colombo, Sri Lanka")).toEqual(["COLOMBO", "SRILANKA"]);
    expect(portParts("Colombo (Sri Lanka)")).toEqual(["COLOMBO", "SRILANKA"]);
    expect(portParts("ＨＡＭＢＵＲＧ，ＧＥＲＭＡＮＹ")).toEqual(["HAMBURG", "GERMANY"]);
    expect(portParts(" , ")).toBeUndefined();
  });

  it("matches a place with or without its qualifier, and not two different qualifiers", () => {
    expect(samePort(["COLOMBO", "SRILANKA"], ["COLOMBO"])).toBe(true);
    expect(samePort(["COLOMBO"], ["COLOMBO", "SRILANKA"])).toBe(true);
    expect(samePort(["COLOMBO", "SRILANKA"], ["COLOMBO", "SRILANKA"])).toBe(true);
    expect(samePort(["SANJOSE", "COSTARICA"], ["SANJOSE", "USA"])).toBe(false);
    expect(samePort(["COLOMBO", "SRILANKA"], ["COLOMBO", "SRILANKA", "ASIA"])).toBe(false);
    expect(samePort(["GALLE"], ["COLOMBO"])).toBe(false);
    expect(samePort([], [])).toBe(false);
  });
});

describe("vessels and units", () => {
  it("drops a ship-type prefix, and only a prefix", () => {
    for (const vessel of [
      "MV Demo Voyager",
      "M/V Demo Voyager",
      "m.v. demo voyager",
      "SS Demo Voyager",
      "Demo Voyager",
    ])
      expect(vesselKey(vessel), vessel).toBe("DEMOVOYAGER");
    expect(vesselKey("Demo MV Voyager")).toBe("DEMOMVVOYAGER");
    expect(vesselKey("MV")).toBe("MV");
    expect(vesselKey("—")).toBeUndefined();
  });

  it("reads a plural unit as its singular", () => {
    expect(unitKey("CARTONS")).toBe("CARTON");
    expect(unitKey("Ctns.")).toBe("CTN");
    expect(unitKey("kgs")).toBe("KG");
    expect(unitKey("KG")).toBe("KG");
    expect(unitKey("PCS")).toBe("PC");
    expect(unitKey("%")).toBeUndefined();
  });
});

describe("goods descriptions and clauses", () => {
  it("keeps the words that carry meaning, once each", () => {
    expect(significantWords("1,200 cartons of Ceylon black tea and the tea of grade BOP")).toEqual([
      "1",
      "200",
      "CARTONS",
      "CEYLON",
      "BLACK",
      "TEA",
      "GRADE",
      "BOP",
    ]);
  });

  it("finds defect terms as whole words", () => {
    expect(defectTermsIn("2 CARTONS WET")).toEqual(["WET"]);
    expect(defectTermsIn("3 drums leaking; packaging torn and stained")).toEqual([
      "TORN",
      "STAINED",
      "LEAKING",
    ]);
    expect(defectTermsIn("INSUFFICIENT\nPACKING")).toEqual(["INSUFFICIENT PACKING"]);
    expect(defectTermsIn("SAID TO CONTAIN 1,200 CARTONS")).toEqual([]);
    expect(defectTermsIn("SHIPPER'S LOAD AND COUNT")).toEqual([]);
    expect(defectTermsIn("WETLANDS SWETTENHAM UNBROKEN")).toEqual([]);
    expect(defectTermsIn("INSUFFICIENT FUNDS FOR PACKING")).toEqual([]);
  });
});

describe("plain decimals", () => {
  it.each([
    ["48500.00", 2, 4850000n],
    ["48500", 2, 4850000n],
    ["48500.5", 2, 4850050n],
    ["0.07", 2, 7n],
    ["0", 2, 0n],
    [" 48500.00 ", 2, 4850000n],
    ["48500.000", 2, 4850000n],
    ["0048500.00", 2, 4850000n],
    ["18600.0", 6, 18600000000n],
    ["999999999999999999", 0, 999999999999999999n],
  ] as const)("reads %j at scale %i as %s", (text, scale, expected) => {
    expect(parseDecimal(text, scale)).toBe(expected);
  });

  it.each([
    "48,500.00",
    "48.500,00",
    "48 500.00",
    "48\u00A0500,00",
    "48'500.00",
    "4,85,000.00",
    "48_500",
    "-48500.00",
    "+48500.00",
    "(48500.00)",
    "4.85e4",
    "0x1F",
    "48500.",
    ".50",
    "48500.00.00",
    "USD 48500.00",
    "48500.00 USD",
    "$48500",
    "４８５００",
    "٤٨٥٠٠",
    "४८५००",
    "Ⅻ",
    "½",
    "NaN",
    "Infinity",
    "",
    " ",
    "1".repeat(19),
  ])("refuses %j", (text) => {
    expect(parseDecimal(text, 2)).toBeUndefined();
  });

  it("refuses decimal places the scale cannot hold, unless they are zeros", () => {
    expect(parseDecimal("48500.005", 2)).toBeUndefined();
    expect(parseDecimal("48500.0050", 3)).toBe(48500005n);
    expect(parseDecimal("1.5", 0)).toBeUndefined();
    expect(parseDecimal("1.0", 0)).toBe(1n);
  });

  it("reads a quantity or weight, but not one that may be a point-grouped thousand", () => {
    expect(parseQuantity("18600")).toBe(18600000000n);
    expect(parseQuantity("18600.0")).toBe(18600000000n);
    expect(parseQuantity("18600.500")).toBe(18600500000n);
    expect(parseQuantity("18.6")).toBe(18600000n);
    expect(parseQuantity("18.6000")).toBe(18600000n);
    for (const text of ["18.600", "1.200", "950.500", "18,600", "18.600,5", "1.2e3"])
      expect(parseQuantity(text), text).toBeUndefined();
  });

  it("reads whole numbers of at most nine digits", () => {
    expect(parseInteger("1200")).toBe(1200);
    expect(parseInteger(" 21 ")).toBe(21);
    expect(parseInteger("0")).toBe(0);
    for (const text of ["1,200", "12.0", "-1", "1e3", "１２", "", "1234567890"])
      expect(parseInteger(text), text).toBeUndefined();
  });
});

describe("money", () => {
  it("reads a currency code and nothing else", () => {
    expect(normaliseCurrency("USD")).toBe("USD");
    expect(normaliseCurrency(" usd ")).toBe("USD");
    for (const text of ["US$", "$", "USDT", "US", "U.S.D.", "ＵＳＤ", "ЕUR", "", "DOLLARS"])
      expect(normaliseCurrency(text), text).toBeUndefined();
  });

  it("knows the currencies whose minor unit is not a hundredth", () => {
    expect(minorDigits("USD")).toBe(2);
    expect(minorDigits("EUR")).toBe(2);
    expect(minorDigits("LKR")).toBe(2);
    expect(minorDigits("JPY")).toBe(0);
    expect(minorDigits("KWD")).toBe(3);
  });

  it("converts to minor units without floating point", () => {
    expect(minorUnits("48500.00", "USD")).toBe(4850000n);
    expect(minorUnits("0.1", "USD")).toBe(10n);
    expect(minorUnits("7250000", "JPY")).toBe(7250000n);
    expect(minorUnits("7250000.5", "JPY")).toBeUndefined();
    expect(minorUnits("12.345", "KWD")).toBe(12345n);
    expect(minorUnits("12.345", "USD")).toBeUndefined();
    // Extra decimal places are refused even as zeros: "51.500" is not read as 51.50.
    expect(minorUnits("51.500", "USD")).toBeUndefined();
    expect(minorUnits("48500.000", "USD")).toBeUndefined();
    expect(minorUnits("7250000.0", "JPY")).toBeUndefined();
    expect(minorUnits("48500.0", "USD")).toBe(4850000n);
    expect(minorUnits("90071992547409.93", "USD")).toBe(9007199254740993n);
  });

  it("formats minor units the same on every machine", () => {
    expect(formatMoney(4850000n, "USD")).toBe("USD 48,500.00");
    expect(formatMoney(7n, "USD")).toBe("USD 0.07");
    expect(formatMoney(0n, "USD")).toBe("USD 0.00");
    expect(formatMoney(100000000000n, "EUR")).toBe("EUR 1,000,000,000.00");
    expect(formatMoney(7250000n, "JPY")).toBe("JPY 7,250,000");
    expect(formatMoney(12345n, "KWD")).toBe("KWD 12.345");
  });

  it("reads a tolerance from 0 to 100 percent", () => {
    expect(parsePercent("5")).toBe(50000n);
    expect(parsePercent("5%")).toBe(50000n);
    expect(parsePercent("5 %")).toBe(50000n);
    expect(parsePercent("2.5")).toBe(25000n);
    expect(parsePercent("0")).toBe(0n);
    expect(parsePercent("100")).toBe(1000000n);
    for (const text of ["100.01", "101", "-5", "+5", "+/- 5", "5%%", "five", "5,0", "0.00001", ""])
      expect(parsePercent(text), text).toBeUndefined();
    expect(formatPercent(50000n)).toBe("5");
    expect(formatPercent(52500n)).toBe("5.25");
    expect(formatPercent(1n)).toBe("0.0001");
  });

  it("applies a tolerance exactly at the limit", () => {
    // 5% on 48,500.00 is 50,925.00.
    expect(withinTolerance(5092500n, 4850000n, 50000n)).toBe(true);
    expect(withinTolerance(5092501n, 4850000n, 50000n)).toBe(false);
    expect(withinTolerance(4850000n, 4850000n, 0n)).toBe(true);
    expect(withinTolerance(4850001n, 4850000n, 0n)).toBe(false);
    // A fraction of a cent of allowance is not a cent: 0.0001% of 333,333,333 cents is 333.33 cents.
    expect(withinTolerance(333333666n, 333333333n, 1n)).toBe(true);
    expect(withinTolerance(333333667n, 333333333n, 1n)).toBe(false);
  });
});

describe("dates", () => {
  it("reads YYYY-MM-DD as a day number", () => {
    expect(parseIsoDate("1970-01-01")).toBe(0);
    expect(parseIsoDate("1970-01-02")).toBe(1);
    expect(parseIsoDate("2026-12-03")).toBe(20790);
    expect(parseIsoDate(" 2026-12-03 ")).toBe(20790);
    expect(formatDay(20790)).toBe("2026-12-03");
  });

  it("knows leap years", () => {
    expect(parseIsoDate("2028-02-29")).toBeDefined();
    expect(parseIsoDate("2026-02-29")).toBeUndefined();
    expect(parseIsoDate("2100-02-29")).toBeUndefined();
    expect(parseIsoDate("2000-02-29")).toBeDefined();
    expect((parseIsoDate("2028-03-01") ?? 0) - (parseIsoDate("2028-02-28") ?? 0)).toBe(2);
  });

  it.each([
    "2026-12-32",
    "2026-13-01",
    "2026-00-10",
    "2026-12-00",
    "2026-04-31",
    "26-12-03",
    "2026-12-3",
    "2026/12/03",
    "03.12.2026",
    "03/12/2026",
    "3 December 2026",
    "2026-12-03T00:00:00Z",
    "2026-12-03T23:30:00-05:00",
    "2026-12-03 10:00",
    "20261203",
    "+002026-12-03",
    "1899-12-31",
    "2201-01-01",
    "0000-01-01",
    "２０２６-１２-０３",
    "",
  ])("refuses %j", (text) => {
    expect(parseIsoDate(text)).toBeUndefined();
  });

  it("takes the UTC date of an instant", () => {
    expect(utcDateOf(new Date("2026-12-24T23:59:59.999Z"))).toBe("2026-12-24");
    expect(utcDateOf(new Date("2026-12-25T00:00:00.000Z"))).toBe("2026-12-25");
    expect(utcDateOf(new Date("2026-12-25T01:00:00+05:30"))).toBe("2026-12-24");
    expect(utcDateOf(new Date("2026-12-24T20:00:00-05:00"))).toBe("2026-12-25");
    expect(utcDateOf(new Date("2027-01-01T00:00:00+14:00"))).toBe("2026-12-31");
  });

  it("refuses an instant that is not one, or is out of range", () => {
    expect(() => utcDateOf(new Date("not a date"))).toThrow(RangeError);
    expect(() => utcDateOf(new Date(Number.NaN))).toThrow(RangeError);
    expect(() => utcDateOf(new Date("1800-01-01T00:00:00Z"))).toThrow(RangeError);
    expect(() => utcDateOf(new Date(8.64e15))).toThrow(RangeError);
  });
});

describe("text shown in a detail", () => {
  it("quotes short text as it is", () => {
    expect(show("Demo Importer GmbH")).toBe('"Demo Importer GmbH"');
  });

  it("is one line with no control or format characters", () => {
    expect(show("line one\nline two\ttab\u0000nul\u202Ereversed\u200Bjoined\u2028sep")).toBe(
      '"line one line two tab nul reversed joined sep"',
    );
  });

  it("is cut at 80 characters, counting astral characters once", () => {
    expect(show("x".repeat(80))).toBe(`"${"x".repeat(80)}"`);
    expect(show("x".repeat(81))).toBe(`"${"x".repeat(80)}…"`);
    expect(show("🫖".repeat(100))).toBe(`"${"🫖".repeat(80)}…"`);
    expect(show("x".repeat(1_000_000))).toBe(`"${"x".repeat(80)}…"`);
  });

  it("is always well-formed, even when the cut falls inside a surrogate pair or the text has a lone one", () => {
    for (const text of [
      "a\uD800b",
      "\uDC00",
      `${"x".repeat(639)}🫖tail`,
      "🫖".repeat(1000),
      "\uD83E".repeat(700),
    ]) {
      expect(isWellFormed(show(text)), JSON.stringify(text.slice(0, 8))).toBe(true);
    }
    expect(show("a\uD800b")).toBe('"a b"');
  });
});

describe("well-formed strings", () => {
  it("tells a lone surrogate from a pair", () => {
    expect(isWellFormed("plain 🫖 text")).toBe(true);
    expect(isWellFormed("\uD83E\uDED6")).toBe(true);
    expect(isWellFormed("\uD83E")).toBe(false);
    expect(isWellFormed("\uDED6")).toBe(false);
    expect(isWellFormed("\uDED6\uD83E")).toBe(false);
  });

  it("replaces each lone surrogate and nothing else", () => {
    expect(toWellFormed("a\uD83Eb\uDED6c🫖")).toBe("a\uFFFDb\uFFFDc🫖");
    expect(toWellFormed("plain")).toBe("plain");
  });
});
