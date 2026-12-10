"use client";

import { useQuery } from "@tanstack/react-query";

import { deployments, type PublicDeployments } from "../chain/deployments";

import { useWallet } from "./provider";
import type { WalletAsset } from "./types";

/*
 * What the connected wallet holds: test ADA for fees and collateral, and tUSD-D to pay with.
 *
 * The figures are the wallet's own answer (CIP-30 `getBalance`), so they match what the extension
 * shows. tUSD-D is one token: the asset the deposit policy of this deployment mints. A token with
 * the same name under any other policy is not tUSD-D and is not counted.
 */

export type WalletBalance = {
  /** Lovelace, as a string of digits. */
  lovelace: string;
  /** tUSD-D base units, or null while tUSD-D is not deployed on Preprod: then there is no token to count. */
  tusd: string | null;
};

const DIGITS = /^\d+$/;

export function balanceOf(
  assets: readonly WalletAsset[],
  deposit: PublicDeployments["deposit"],
): WalletBalance {
  const quantity = (unit: string) =>
    assets
      .filter((asset) => asset.unit === unit && DIGITS.test(asset.quantity))
      .reduce((sum, asset) => sum + BigInt(asset.quantity), 0n)
      .toString();
  return {
    lovelace: quantity("lovelace"),
    tusd: deposit ? quantity(`${deposit.policyId}${deposit.assetName}`) : null,
  };
}

/** How often the balance is read again while a page shows it. */
export const BALANCE_REFRESH_MS = 20_000;

/** The connected wallet's balance. Not asked for while no wallet is connected. */
export function useWalletBalance() {
  const { connection } = useWallet();
  return useQuery({
    // The handle is part of the key through the address it answered with: another account, another entry.
    queryKey: ["wallet", "balance", connection?.walletId, connection?.changeAddress],
    queryFn: async () => balanceOf(await connection!.handle.balance(), deployments.deposit),
    enabled: connection !== undefined,
    staleTime: 0,
    refetchInterval: BALANCE_REFRESH_MS,
    refetchOnWindowFocus: true,
    // A locked wallet fails at once and fails again: asking three times helps nobody.
    retry: false,
  });
}
