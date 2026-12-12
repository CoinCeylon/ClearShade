/**
 * The settings of the `ai-check` job that come from the environment (issue #41). The worker's start-up
 * calls this once and passes the result to `runAiCheck`. The API key of the model is not read here:
 * start-up hands it straight to `createAnthropicModelClient` or `createGeminiModelClient`.
 */
import { loadCheckerKey, type CheckerKey } from "./checker-key.js";
import type { SanctionsList } from "./sanctions/match.js";
import { sanctionsListFromEnv, snapshotStaleAlert, type SnapshotStaleAlert } from "./sanctions/snapshot.js";

export const PROVIDER_ENV = "AI_PROVIDER";
export const MODEL_ENV = "ANTHROPIC_MODEL";
export const GEMINI_MODEL_ENV = "GEMINI_MODEL";
export const SERVER_SIDE_FALLBACK_ENV = "AI_SERVER_SIDE_FALLBACK";
export const DEFAULT_MODEL_ID = "claude-opus-5-5";
/**
 * Answers under its own name and reads a sample document in seconds. Aliases are not used: Google may
 * serve another model under them, and the check refuses an answer from a model it did not ask.
 */
export const DEFAULT_GEMINI_MODEL_ID = "gemini-3.6-flash";

/** Who reads the documents. Grounding, the rules and the signed report are the same for both. */
export type AiProvider = "anthropic" | "gemini";

export class AiCheckConfigError extends Error {
  override readonly name = "AiCheckConfigError";
}

export type AiCheckSettings = {
  /** `AI_PROVIDER`: `anthropic` (the default) or `gemini`. */
  provider: AiProvider;
  /** The model that is asked. */
  modelId: string;
  /** `AI_SERVER_SIDE_FALLBACK=true`: another model may answer when the first one declines. */
  serverSideFallback: boolean;
  /** The checker key that signs reports. */
  key: CheckerKey;
  /** The sanctions snapshot for rule R12, or null when `SANCTIONS_MANIFEST_FILE` is not set. */
  sanctions: SanctionsList | null;
  /** Set when the snapshot is more than 30 days old: start-up logs it as a warning. */
  staleSnapshot: SnapshotStaleAlert | null;
};

const MODEL_ID = /^[a-z0-9][a-z0-9.-]{0,63}$/;

/**
 * Reads the settings. Throws if the checker key or the sanctions snapshot is configured but cannot be
 * used, or if a value is not one this job understands: a worker that starts must be able to finish a check.
 */
export function aiCheckSettingsFromEnv(
  env: Readonly<Record<string, string | undefined>>,
  now: Date,
): AiCheckSettings {
  const provider = env[PROVIDER_ENV]?.trim() || "anthropic";
  if (provider !== "anthropic" && provider !== "gemini")
    throw new AiCheckConfigError(`${PROVIDER_ENV} must be anthropic or gemini`);
  const modelEnv = provider === "gemini" ? GEMINI_MODEL_ENV : MODEL_ENV;
  const modelId =
    env[modelEnv]?.trim() || (provider === "gemini" ? DEFAULT_GEMINI_MODEL_ID : DEFAULT_MODEL_ID);
  if (!MODEL_ID.test(modelId)) throw new AiCheckConfigError(`${modelEnv} is not a model ID`);
  const fallback = env[SERVER_SIDE_FALLBACK_ENV]?.trim() || "false";
  if (fallback !== "true" && fallback !== "false")
    throw new AiCheckConfigError(`${SERVER_SIDE_FALLBACK_ENV} must be true or false`);
  // The fallback chain is Anthropic's. With Gemini, an answer from another model is never used.
  if (provider === "gemini" && fallback === "true")
    throw new AiCheckConfigError(`${SERVER_SIDE_FALLBACK_ENV} works with AI_PROVIDER=anthropic only`);
  const sanctions = sanctionsListFromEnv(env);
  return {
    provider,
    modelId,
    serverSideFallback: fallback === "true",
    key: loadCheckerKey(env),
    sanctions,
    staleSnapshot: sanctions === null ? null : snapshotStaleAlert(sanctions, now),
  };
}
