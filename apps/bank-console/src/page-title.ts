import { useEffect } from "react";

import { useConfig } from "./providers";

/** Names the page in the browser tab, with the bank after it: "Inbox · Bank A (Colombo)". */
export function usePageTitle(page: string): void {
  const { displayName } = useConfig();
  useEffect(() => {
    document.title = `${page} · ${displayName}`;
  }, [page, displayName]);
}
