import { useQuery } from "@tanstack/react-query";

import { fetchConfig } from "./api/contract/config.js";

/*
 * Who this console belongs to, as the screens use it. What is asked of the node and what is
 * accepted back is in ./api/contract/config.ts.
 */

export * from "./api/contract/config.js";

export const CONFIG_KEY = ["config"] as const;

/** The configuration does not change while a node runs, so it is read once per page load. */
export function useConfigQuery() {
  return useQuery({
    queryKey: CONFIG_KEY,
    queryFn: ({ signal }) => fetchConfig(signal),
    staleTime: Infinity,
  });
}
