import { describe, expect, it } from "vitest";

import { txUrl } from "../src/index.js";

const TEMPLATE = "https://explorer.example/transaction/{hash}";
const HASH = `ab${"01".repeat(31)}`;

describe("txUrl", () => {
  it("fills the hash into the template", () => {
    expect(txUrl(TEMPLATE, HASH)).toBe(`https://explorer.example/transaction/${HASH}`);
  });

  it("fills every place the template names the hash, and keeps the rest of it", () => {
    expect(txUrl("https://explorer.example/tx/{hash}?network=preprod#{hash}", HASH)).toBe(
      `https://explorer.example/tx/${HASH}?network=preprod#${HASH}`,
    );
  });

  it("writes the hash in lower case", () => {
    expect(txUrl(TEMPLATE, HASH.toUpperCase())).toBe(`https://explorer.example/transaction/${HASH}`);
  });

  it.each([
    ["not hexadecimal", "z".repeat(64)],
    ["too short", "ab12"],
    ["too long", `${HASH}00`],
    ["empty", ""],
    ["a path that climbs out of the template", "../../evil?x=1"],
    ["a hash with something after it", `${HASH}/../../evil`],
  ])("gives no link for a hash that is %s", (_, hash) => {
    expect(txUrl(TEMPLATE, hash)).toBeNull();
  });

  it.each([
    ["has no place for the hash", "https://explorer.example/transaction/"],
    ["is not an address", "{hash}"],
    ["would run a script", "javascript:alert('{hash}')"],
    ["points at a file", "file:///tmp/{hash}"],
  ])("gives no link when the template %s", (_, template) => {
    expect(txUrl(template, HASH)).toBeNull();
  });
});
