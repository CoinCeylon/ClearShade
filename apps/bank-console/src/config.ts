import { useQuery } from "@tanstack/react-query";
import { z } from "zod";

import { api } from "./api/client";

/*
 * Who this console belongs to. One build serves every bank, so the bank's name, look and roles are
 * not compiled in: the node answers `GET /api/config` (public, no session) when the page loads.
 *
 * The schema is the same as `ConsoleConfigSchema` in apps/bank-node/src/console-host.ts;
 * test/config.test.ts fails if the two drift apart. An answer that does not fit is refused: the
 * theme is one of three names and never a colour, and an explorer link is always https.
 */

export const THEMES = ["bank-a", "bank-b", "bank-c"] as const;
export const BANK_ROLES = ["lender", "importer-bank"] as const;
export type BankRole = (typeof BANK_ROLES)[number];

const txTemplate = z
  .url({ protocol: /^https$/ })
  .refine((value) => value.includes("{hash}"), "must contain {hash}");

export const ConsoleConfigSchema = z.object({
  bankId: z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/),
  displayName: z.string().trim().min(1).max(60),
  theme: z.enum(THEMES),
  roles: z.array(z.enum(BANK_ROLES)).min(1),
  networks: z.object({ cardano: z.literal("preprod"), midnight: z.literal("preview") }),
  explorers: z.object({ cardanoTx: txTemplate, midnightTx: txTemplate }),
});
export type ConsoleConfig = z.infer<typeof ConsoleConfigSchema>;

export const CONFIG_KEY = ["config"] as const;

export async function fetchConfig(signal?: AbortSignal): Promise<ConsoleConfig> {
  return ConsoleConfigSchema.parse(await api<unknown>("/api/config", signal ? { signal } : {}));
}

/** The configuration does not change while a node runs, so it is read once per page load. */
export function useConfigQuery() {
  return useQuery({
    queryKey: CONFIG_KEY,
    queryFn: ({ signal }) => fetchConfig(signal),
    staleTime: Infinity,
  });
}
