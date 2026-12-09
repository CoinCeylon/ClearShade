import type { ReactNode } from "react";

import { PortalShell } from "./portal-shell";

/** Shared by the carrier, exporter, importer and admin portals. */
export default function PortalLayout({ children }: { children: ReactNode }) {
  return <PortalShell>{children}</PortalShell>;
}
