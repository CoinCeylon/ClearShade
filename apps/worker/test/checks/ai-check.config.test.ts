import { describe, expect, it } from "vitest";

import { AiCheckConfigError, aiCheckSettingsFromEnv } from "../../src/checks/ai-check.config.js";
import { CheckerKey, CheckerKeyConfigError } from "../../src/checks/checker-key.js";
import { FICTIONAL_MANIFEST } from "./fixtures.js";

/* A test checker seed derived here from a constant: the bytes 0 to 31. Fixed and public, so it signs nothing real. */
const COUNTING = Uint8Array.from({ length: 32 }, (_, index) => index);
const SEED = Buffer.from(COUNTING).toString("hex");
const NOW = new Date("2026-12-12T08:00:00.000Z");
const env = (extra: Record<string, string | undefined> = {}) => ({ CHECKER_ED25519_SECRET: SEED, ...extra });

describe("the settings of the ai-check job", () => {
  it("default to the model the design names, with fallbacks off and no sanctions list", () => {
    const settings = aiCheckSettingsFromEnv(env(), NOW);
    expect(settings.modelId).toBe("claude-opus-5-5");
    expect(settings.serverSideFallback).toBe(false);
    expect(settings.sanctions).toBeNull();
    expect(settings.staleSnapshot).toBeNull();
    expect(settings.key.publicKey).toEqual(CheckerKey.fromSeed(COUNTING).publicKey);
  });

  it("read the model, the fallback switch and the sanctions snapshot", () => {
    const settings = aiCheckSettingsFromEnv(
      env({
        ANTHROPIC_MODEL: " claude-sonnet-5-5 ",
        AI_SERVER_SIDE_FALLBACK: "true",
        SANCTIONS_MANIFEST_FILE: FICTIONAL_MANIFEST,
      }),
      NOW,
    );
    expect(settings.modelId).toBe("claude-sonnet-5-5");
    expect(settings.serverSideFallback).toBe(true);
    expect(settings.sanctions?.listsVersion).toBe("fictional-2026-12-01");
    expect(settings.staleSnapshot).toBeNull();
    expect(aiCheckSettingsFromEnv(env({ AI_SERVER_SIDE_FALLBACK: "false" }), NOW).serverSideFallback).toBe(
      false,
    );
    expect(
      aiCheckSettingsFromEnv(env({ AI_SERVER_SIDE_FALLBACK: "", ANTHROPIC_MODEL: "" }), NOW),
    ).toMatchObject({
      modelId: "claude-opus-5-5",
      serverSideFallback: false,
    });
  });

  it("default to Anthropic, and read Gemini with its own model setting when AI_PROVIDER=gemini", () => {
    expect(aiCheckSettingsFromEnv(env(), NOW).provider).toBe("anthropic");
    expect(aiCheckSettingsFromEnv(env({ AI_PROVIDER: "" }), NOW).provider).toBe("anthropic");
    const gemini = aiCheckSettingsFromEnv(
      env({ AI_PROVIDER: "gemini", ANTHROPIC_MODEL: "claude-sonnet-5-5" }),
      NOW,
    );
    expect(gemini).toMatchObject({
      provider: "gemini",
      modelId: "gemini-3.6-flash",
      serverSideFallback: false,
    });
    expect(
      aiCheckSettingsFromEnv(env({ AI_PROVIDER: " gemini ", GEMINI_MODEL: " gemini-3.8-flash " }), NOW)
        .modelId,
    ).toBe("gemini-3.8-flash");
    expect(aiCheckSettingsFromEnv(env({ GEMINI_MODEL: "gemini-3.8-flash" }), NOW).modelId).toBe(
      "claude-opus-5-5",
    );
  });

  it("refuse a provider it does not know, a Gemini model ID that is not one, and fallbacks with Gemini", () => {
    for (const value of ["openai", "Gemini", "google", "claude"])
      expect(() => aiCheckSettingsFromEnv(env({ AI_PROVIDER: value }), NOW), value).toThrow(
        "AI_PROVIDER must be anthropic or gemini",
      );
    expect(() =>
      aiCheckSettingsFromEnv(env({ AI_PROVIDER: "gemini", GEMINI_MODEL: "Gemini Flash" }), NOW),
    ).toThrow("GEMINI_MODEL is not a model ID");
    expect(() =>
      aiCheckSettingsFromEnv(env({ AI_PROVIDER: "gemini", AI_SERVER_SIDE_FALLBACK: "true" }), NOW),
    ).toThrow("AI_SERVER_SIDE_FALLBACK works with AI_PROVIDER=anthropic only");
  });

  it("report a sanctions snapshot that is more than 30 days old", () => {
    const later = new Date("2027-02-01T00:00:00.000Z");
    const settings = aiCheckSettingsFromEnv(env({ SANCTIONS_MANIFEST_FILE: FICTIONAL_MANIFEST }), later);
    expect(settings.staleSnapshot).toMatchObject({ alert: "sanctions-snapshot-stale", ageDays: 62 });
  });

  it("refuse a switch that is neither true nor false, and a model ID that is not one", () => {
    for (const value of ["yes", "1", "TRUE", "on"])
      expect(() => aiCheckSettingsFromEnv(env({ AI_SERVER_SIDE_FALLBACK: value }), NOW), value).toThrow(
        AiCheckConfigError,
      );
    for (const value of ["Claude Opus", "claude opus", "claude/opus", "-claude", "a".repeat(65)])
      expect(() => aiCheckSettingsFromEnv(env({ ANTHROPIC_MODEL: value }), NOW), value).toThrow(
        AiCheckConfigError,
      );
  });

  it("do not start without the checker key, or with a sanctions snapshot that cannot be loaded", () => {
    expect(() => aiCheckSettingsFromEnv({}, NOW)).toThrow(CheckerKeyConfigError);
    expect(() =>
      aiCheckSettingsFromEnv(env({ SANCTIONS_MANIFEST_FILE: "/nonexistent/manifest.json" }), NOW),
    ).toThrow(/ENOENT/);
  });

  it("never read the model's API key, and an error names a setting, never a value", () => {
    const watched = new Proxy(
      env({ ANTHROPIC_API_KEY: "FAKE-KEY-FOR-TEST", AI_SERVER_SIDE_FALLBACK: "maybe-FAKE" }),
      {
        get(target, name) {
          if (name === "ANTHROPIC_API_KEY") throw new Error("the API key was read");
          return Reflect.get(target, name) as unknown;
        },
      },
    );
    const error: unknown = (() => {
      try {
        return aiCheckSettingsFromEnv(watched, NOW);
      } catch (thrown) {
        return thrown;
      }
    })();
    expect(error).toBeInstanceOf(AiCheckConfigError);
    expect((error as Error).message).toBe("AI_SERVER_SIDE_FALLBACK must be true or false");
    expect(
      aiCheckSettingsFromEnv(
        new Proxy(env({ ANTHROPIC_API_KEY: "FAKE-KEY-FOR-TEST" }), {
          get(target, name) {
            if (name === "ANTHROPIC_API_KEY") throw new Error("the API key was read");
            return Reflect.get(target, name) as unknown;
          },
        }),
        NOW,
      ).modelId,
    ).toBe("claude-opus-5-5");
  });
});
