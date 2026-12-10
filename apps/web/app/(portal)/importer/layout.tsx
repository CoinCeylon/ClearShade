import type { ReactNode } from "react";

import { WalletProvider } from "@/lib/wallet/provider";

import { WalletPagesGate } from "./wallet-pages-gate";

/**
 * Every importer page shares one wallet connection, so moving from Wallet to Offers does not ask
 * the wallet again. The wallet library is fetched only under these pages, and only once the page
 * runs under the importer pages' own security policy (see the gate).
 */
export default function ImporterLayout({ children }: { children: ReactNode }) {
  return (
    <WalletPagesGate>
      <WalletProvider>{children}</WalletProvider>
    </WalletPagesGate>
  );
}
