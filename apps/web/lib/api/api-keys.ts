import { z } from "zod";

import { api, post } from "./client";

/*
 * API keys of the caller's own organisation (DESIGN §8.3). The API stores only a hash of each key:
 * a list holds the prefix, and the whole key comes back once, in the answer to creating it.
 *
 * TODO(#15): shapes proposed on issue #34. Confirm them against the OpenAPI when #15 lands.
 */

export const ApiKeySchema = z.object({
  id: z.string(),
  name: z.string(),
  /** The first characters of the key, enough to tell keys apart: `cs_test_…`. */
  prefix: z.string(),
  scopes: z.array(z.string()),
  createdAt: z.iso.datetime(),
  lastUsedAt: z.iso.datetime().nullable(),
  revokedAt: z.iso.datetime().nullable(),
});
export type ApiKey = z.infer<typeof ApiKeySchema>;

export const CreatedApiKeySchema = ApiKeySchema.extend({ key: z.string().min(1) });
export type CreatedApiKey = z.infer<typeof CreatedApiKeySchema>;

/** What a carrier's own systems may do with a key (the permission names of #15). */
export const CARRIER_SCOPES = [
  { scope: "title:issue", label: "Issue titles" },
  { scope: "title:approve-surrender", label: "Approve surrenders" },
] as const;

export function scopeLabel(scope: string): string {
  return CARRIER_SCOPES.find((entry) => entry.scope === scope)?.label ?? scope;
}

export const NewApiKeySchema = z.object({
  name: z.string().trim().min(1, "Give the key a name, such as the system that will use it").max(80),
  scopes: z.array(z.string()).min(1, "Choose at least one thing the key may do"),
});
export type NewApiKey = z.infer<typeof NewApiKeySchema>;

export async function listApiKeys(signal?: AbortSignal): Promise<ApiKey[]> {
  return z.array(ApiKeySchema).parse(await api<unknown>("/v1/api-keys", signal ? { signal } : {}));
}

export async function createApiKey(input: NewApiKey): Promise<CreatedApiKey> {
  return CreatedApiKeySchema.parse(await post<unknown>("/v1/api-keys", input));
}

export async function revokeApiKey(id: string): Promise<void> {
  await post<undefined>(`/v1/api-keys/${encodeURIComponent(id)}/revoke`);
}
