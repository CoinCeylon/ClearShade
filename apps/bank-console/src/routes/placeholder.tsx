import { EmptyState } from "@clearshade/ui";
import { useEffect } from "react";

import type { NavItem } from "../nav";
import { useConfig } from "../providers";

/**
 * A menu item whose screen is not built yet. It says what the page will hold, so the menu can be
 * walked through in the demo before the screens exist.
 * TODO(#46): replace each one with its screen.
 */
export function Placeholder({ item }: { item: NavItem }) {
  const { displayName } = useConfig();
  useEffect(() => {
    document.title = `${item.label} · ${displayName}`;
  }, [item.label, displayName]);

  return (
    <EmptyState title={item.label}>
      <p>{item.holds}</p>
      <p className="mt-2">This screen is built in issue #46. Nothing is read from your bank node here yet.</p>
    </EmptyState>
  );
}
