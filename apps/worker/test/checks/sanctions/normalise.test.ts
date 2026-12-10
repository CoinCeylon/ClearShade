import { describe, expect, it } from "vitest";

import { imoNumberIn, normaliseName, orderParty } from "../../../src/checks/sanctions/normalise.js";

const spaced = (text: string, vessel = false) => normaliseName(text, { vessel }).spaced;

describe("sanctions name normalisation", () => {
  it.each([
    // diacritics
    ["Xörnqvist Façade Handel", "XORNQVIST FACADE HANDEL"],
    ["Ñandú Çağrı Żółć", "NANDU CAGRI ZOLC"],
    ["Ørsted Łódź Þór Æther Œuvre Straße", "ORSTED LODZ THOR AETHER OEUVRE STRASSE"],
    ["İstanbul ırmak", "ISTANBUL IRMAK"],
    ["e\u0301cole", "ECOLE"],
    // compatibility forms
    ["Ｂｌａｃｋｌｉｓｔｅｄ ﬁrm", "BLACKLISTED FIRM"],
    // punctuation becomes spaces
    ["Blacklisted-Trading (Hamburg)", "BLACKLISTED TRADING HAMBURG"],
    ["O'Example & Sons", "O EXAMPLE SONS"],
    ["A.B.C. Trading", "A B C TRADING"],
    ["  Blacklisted \t Trading\n", "BLACKLISTED TRADING"],
    // legal forms are dropped
    ["Blacklisted Trading Company Limited", "BLACKLISTED TRADING"],
    ["Blacklisted Trading Co., Ltd.", "BLACKLISTED TRADING"],
    ["Blacklisted Trading (Pvt) Ltd", "BLACKLISTED TRADING"],
    ["Blacklisted Trading Private Limited", "BLACKLISTED TRADING"],
    ["Blacklisted Trading LLC", "BLACKLISTED TRADING"],
    ["Blacklisted Trading Inc.", "BLACKLISTED TRADING"],
    ["Blacklisted Trading GmbH", "BLACKLISTED TRADING"],
    ["Blacklisted Trading S.A.", "BLACKLISTED TRADING S A"],
    ["Blacklisted Trading SA", "BLACKLISTED TRADING"],
    ["Blacklisted Trading PLC", "BLACKLISTED TRADING"],
    ["Blacklisted Trading Corp", "BLACKLISTED TRADING"],
    ["Blacklisted Limited Trading", "BLACKLISTED TRADING"],
    // invisible characters do not split a word
    ["Black\u200Blisted Tra\u00ADding\u2060", "BLACKLISTED TRADING"],
    ["\uFEFF\u202EBlacklisted\u202C Trading", "BLACKLISTED TRADING"],
  ])("%j is compared as %j", (text, expected) => {
    expect(spaced(text)).toBe(expected);
  });

  it("keeps a name that is nothing but legal forms", () => {
    expect(spaced("Company Limited")).toBe("COMPANY LIMITED");
    expect(spaced("SA")).toBe("SA");
  });

  it.each([
    ["MV Sanctioned Star", "SANCTIONED STAR"],
    ["M/V Sanctioned Star", "SANCTIONED STAR"],
    ["m.v. Sanctioned Star", "SANCTIONED STAR"],
    ["MT Sanctioned Star", "SANCTIONED STAR"],
    ["SS Sanctioned Star", "SANCTIONED STAR"],
    ["Sanctioned Star", "SANCTIONED STAR"],
    ["Sanctioned MV Star", "SANCTIONED MV STAR"],
  ])("drops the vessel prefix of %j", (text, expected) => {
    expect(spaced(text, true)).toBe(expected);
  });

  it("drops a vessel prefix only for a vessel", () => {
    expect(spaced("MT Holdings")).toBe("MT HOLDINGS");
    expect(spaced("SS Trading")).toBe("SS TRADING");
  });

  it("gives the words, the name with single spaces, and the name without spaces", () => {
    expect(normaliseName("Blacklisted  Trading Co.")).toEqual({
      tokens: ["BLACKLISTED", "TRADING"],
      spaced: "BLACKLISTED TRADING",
      joined: "BLACKLISTEDTRADING",
      foreign: false,
    });
    expect(normaliseName(" — ")).toEqual({ tokens: [], spaced: "", joined: "", foreign: false });
  });

  describe("letters of other alphabets", () => {
    it.each([
      ["Cyrillic", "Демо Чай"],
      ["Greek", "Δοκιμή"],
      ["Han", "测试贸易公司"],
      ["Arabic", "شركة تجريبية"],
      ["one Cyrillic letter among Latin ones", "Blacklisted Tr\u0430ding"],
      ["one Greek letter among Latin ones", "Blacklisted Tradin\u0393"],
    ])("marks a name with %s letters as not reliably screened", (_, text) => {
      expect(normaliseName(text).foreign).toBe(true);
    });

    it("does not mark Latin names, with or without diacritics, digits or symbols", () => {
      for (const text of ["Blacklisted Trading", "Xörnqvist Façade", "Ørsted Łódź", "Trading 2000 №7 €"])
        expect(normaliseName(text).foreign, text).toBe(false);
    });

    it("folds Cyrillic and Greek look-alikes to the Latin letter for matching, and still marks the name", () => {
      // В, а, с, к, е are Cyrillic (U+0412, U+0430, U+0441, U+043A, U+0435).
      const disguised = normaliseName("\u0412l\u0430\u0441\u043Alist\u0435d Trading");
      expect(disguised.spaced).toBe("BLACKLISTED TRADING");
      expect(disguised.foreign).toBe(true);
      // Α and Ο are Greek (U+0391, U+039F).
      const greek = normaliseName("S\u0391NCTI\u039FNED ST\u0391R");
      expect(greek.spaced).toBe("SANCTIONED STAR");
      expect(greek.foreign).toBe(true);
    });
  });
});

describe("a consignee to order", () => {
  const party = (text: string) => orderParty(normaliseName(text)).spaced;

  it.each([
    ["TO ORDER OF BANK C (HAMBURG)", "BANK C HAMBURG"],
    ["TO THE ORDER OF BANK C", "BANK C"],
    ["To the order of: Blacklisted Trading Co.", "BLACKLISTED TRADING"],
    ["ORDER OF BANK C", "BANK C"],
    ["TO ORDER BANK C", "BANK C"],
  ])("%j names %j", (text, expected) => {
    expect(party(text)).toBe(expected);
  });

  it("a bare 'to order' names nobody", () => {
    expect(party("TO ORDER")).toBe("");
    expect(party("To the order")).toBe("");
  });

  it("leaves any other name as it is", () => {
    expect(party("Demo Importer GmbH")).toBe("DEMO IMPORTER");
    expect(party("Bank of the Order")).toBe("BANK OF THE ORDER");
    expect(party("To Whom It May Concern")).toBe("TO WHOM IT MAY CONCERN");
  });
});

describe("IMO numbers in a vessel field", () => {
  it.each([
    ["MV Demo Voyager (IMO 9999999)", "9999999"],
    ["Vessel: Demo Voyager IMO: 9999998", "9999998"],
    ["IMO No. 9999999", "9999999"],
    ["imo number 9999999", "9999999"],
    ["IMO9999999", "9999999"],
  ])("finds the number in %j", (text, expected) => {
    expect(imoNumberIn(text)).toBe(expected);
  });

  it.each([
    "MV Demo Voyager",
    "Voyage 9999999",
    "IMO 999999",
    "IMO 99999990",
    "PRIMO 9999999",
    "IMO class 9999999",
  ])("finds none in %j", (text) => {
    expect(imoNumberIn(text)).toBeUndefined();
  });
});
