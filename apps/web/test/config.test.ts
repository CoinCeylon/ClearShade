// @vitest-environment node
import { describe, expect, it } from "vitest";

import { parsePublicConfig } from "@/lib/config";

describe("parsePublicConfig", () => {
  it("builds from a fresh clone with no env file, using the stand-in API", () => {
    const config = parsePublicConfig({});
    expect(config.standIn).toBe(true);
    expect(config.apiUrl).toBe("/mock-api");
    expect(config.appUrl).toBe("http://localhost:3000");
  });

  it("uses the real API as soon as its address is set", () => {
    const config = parsePublicConfig({ NEXT_PUBLIC_API_URL: "http://127.0.0.1:4000/" });
    expect(config.standIn).toBe(false);
    expect(config.apiUrl).toBe("http://127.0.0.1:4000");
  });

  it("treats an empty value as not set", () => {
    expect(parsePublicConfig({ NEXT_PUBLIC_API_URL: "" }).standIn).toBe(true);
  });

  it("stops the build for a value that is set but wrong, naming the variable and not its value", () => {
    const attempt = () => parsePublicConfig({ NEXT_PUBLIC_APP_URL: "not a url with s3cret" });
    expect(attempt).toThrow(/NEXT_PUBLIC_APP_URL/);
    expect(attempt).not.toThrow(/s3cret/);
  });

  it("requires {hash} in the explorer link templates", () => {
    expect(() =>
      parsePublicConfig({
        NEXT_PUBLIC_CARDANO_TX_URL_TEMPLATE: "https://preprod.cardanoscan.io/transaction/",
      }),
    ).toThrow(/NEXT_PUBLIC_CARDANO_TX_URL_TEMPLATE/);
  });

  it("builds explorer links from the templates", () => {
    const config = parsePublicConfig({
      NEXT_PUBLIC_CARDANO_TX_URL_TEMPLATE: "https://explorer.example/tx/{hash}",
    });
    expect(config.cardanoTxUrl("ab12")).toBe("https://explorer.example/tx/ab12");
    // A hash is hex, but whatever is passed must not be able to change where the link goes.
    expect(config.cardanoTxUrl("../../evil?x=1")).toBe("https://explorer.example/tx/..%2F..%2Fevil%3Fx%3D1");
    expect(config.cardanoTxUrlTemplate).toBe("https://explorer.example/tx/{hash}");
    expect(config.midnightTxUrlTemplate).toContain("{hash}");
  });

  it("publishes the checker's public key when it is set, in one spelling", () => {
    expect(parsePublicConfig({}).checkerPublicKey).toBeNull();
    expect(parsePublicConfig({ NEXT_PUBLIC_CHECKER_PUBLIC_KEY: "AB".repeat(32) }).checkerPublicKey).toBe(
      "ab".repeat(32),
    );
    expect(() => parsePublicConfig({ NEXT_PUBLIC_CHECKER_PUBLIC_KEY: "not-a-key" })).toThrow(
      /NEXT_PUBLIC_CHECKER_PUBLIC_KEY/,
    );
  });
});
