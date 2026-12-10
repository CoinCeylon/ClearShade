"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";

import { connectWallet, readIdentity } from "./connect";
import { meshConnector } from "./mesh";
import { WalletError, type Connection, type InstalledWallet, type WalletConnector } from "./types";

/*
 * The importer's wallet for every importer page (issue #47).
 *
 * What is kept between visits is the wallet's name and nothing else, so the page can offer
 * "Reconnect Lace". No address, key hash, balance or signature is stored anywhere: they are read
 * from the wallet again each time.
 */

/** Where the name of the last connected wallet is kept. A name such as "lace": not a secret. */
export const REMEMBERED_WALLET = "clearshade.wallet";
const WALLET_NAME = /^[\w.-]{1,40}$/;

function remember(walletId: string | undefined): void {
  try {
    if (walletId === undefined) window.localStorage.removeItem(REMEMBERED_WALLET);
    else if (WALLET_NAME.test(walletId)) window.localStorage.setItem(REMEMBERED_WALLET, walletId);
  } catch {
    // Storage is switched off in this browser: the wallet still works, it is just not remembered.
  }
}

function remembered(): string | undefined {
  try {
    const value = window.localStorage.getItem(REMEMBERED_WALLET);
    return value !== null && WALLET_NAME.test(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

export type WalletState =
  | { status: "idle" }
  | { status: "connecting"; walletId: string }
  | { status: "connected"; connection: Connection }
  | { status: "error"; walletId: string; error: WalletError };

export type WalletContextValue = {
  /** The wallet extensions in this browser. Undefined until the first look. */
  installed: InstalledWallet[] | undefined;
  /** The wallet connected last time, if it is still installed. */
  remembered: string | undefined;
  state: WalletState;
  /** The connection, when there is one. */
  connection: Connection | undefined;
  connect: (walletId: string) => Promise<void>;
  /** Forgets the wallet here. The extension keeps its permission until the user removes it there. */
  disconnect: () => void;
  /** Looks for wallet extensions again: one may have been installed or switched on since. */
  lookAgain: () => Promise<void>;
  /** Reads the wallet's network and address again, and takes over a new address if there is one. */
  refresh: () => Promise<void>;
  /**
   * True from the moment the wallet is found to answer with another address until the user
   * dismisses the notice. The connection already holds the new address by then.
   */
  addressChanged: boolean;
  dismissAddressChange: () => void;
};

const WalletContext = createContext<WalletContextValue | undefined>(undefined);

/** Extensions add themselves to the page a moment after it loads, so the list is read more than once. */
const LOOK_AGAIN_MS = [400, 1500];

export function WalletProvider({
  children,
  connector = meshConnector,
}: {
  children: ReactNode;
  /** Tests pass their own. The app always uses Mesh. */
  connector?: WalletConnector;
}) {
  const [installed, setInstalled] = useState<InstalledWallet[]>();
  const [lastWallet, setLastWallet] = useState<string>();
  const [state, setState] = useState<WalletState>({ status: "idle" });
  const [addressChanged, setAddressChanged] = useState(false);
  /** Counts connection attempts, so the answer to an old one cannot replace a newer one. */
  const attempt = useRef(0);

  const look = useCallback(async () => {
    try {
      const found = await connector.installed();
      setInstalled((current) =>
        current && current.map((wallet) => wallet.id).join() === found.map((wallet) => wallet.id).join()
          ? current
          : found,
      );
    } catch {
      // The wallet library did not load. With no list there is nothing to connect to.
      setInstalled((current) => current ?? []);
    }
  }, [connector]);

  useEffect(() => {
    setLastWallet(remembered());
    void look();
    const timers = LOOK_AGAIN_MS.map((delay) => window.setTimeout(() => void look(), delay));
    return () => timers.forEach((timer) => window.clearTimeout(timer));
  }, [look]);

  const connect = useCallback(
    async (walletId: string) => {
      const mine = ++attempt.current;
      setState({ status: "connecting", walletId });
      setAddressChanged(false);
      try {
        const connection = await connectWallet(connector, walletId);
        if (attempt.current !== mine) return;
        remember(walletId);
        setLastWallet(walletId);
        setState({ status: "connected", connection });
      } catch (error) {
        if (attempt.current !== mine) return;
        setState({
          status: "error",
          walletId,
          error: error instanceof WalletError ? error : new WalletError("failed"),
        });
      }
    },
    [connector],
  );

  const disconnect = useCallback(() => {
    attempt.current++;
    remember(undefined);
    setLastWallet(undefined);
    setAddressChanged(false);
    setState({ status: "idle" });
  }, []);

  // CIP-30 has no "account changed" event. When the window gets focus again the wallet is read
  // again: the user may have switched account or network in the extension meanwhile.
  const connection = state.status === "connected" ? state.connection : undefined;
  const refresh = useCallback(async () => {
    if (!connection) return;
    const mine = attempt.current;
    try {
      const now = await readIdentity(connection.handle);
      if (attempt.current !== mine || now.changeAddress === connection.changeAddress) return;
      setState({ status: "connected", connection: { ...connection, ...now } });
      setAddressChanged(true);
    } catch (error) {
      if (attempt.current !== mine) return;
      // Now on mainnet, or on an address this app cannot use: the connection ends. A wallet that
      // is only locked stays connected here; it will be asked again before any signature.
      if (
        error instanceof WalletError &&
        (error.code === "mainnet-refused" || error.code === "unsupported-address")
      ) {
        attempt.current++;
        setState({ status: "error", walletId: connection.walletId, error });
      }
    }
  }, [connection]);

  useEffect(() => {
    const onFocus = () => {
      void look();
      void refresh();
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [look, refresh]);

  const value = useMemo<WalletContextValue>(
    () => ({
      installed,
      remembered:
        lastWallet !== undefined && installed?.some((wallet) => wallet.id === lastWallet)
          ? lastWallet
          : undefined,
      state,
      connection,
      connect,
      disconnect,
      lookAgain: look,
      refresh,
      addressChanged,
      dismissAddressChange: () => setAddressChanged(false),
    }),
    [installed, lastWallet, state, connection, connect, disconnect, look, refresh, addressChanged],
  );

  return <WalletContext.Provider value={value}>{children}</WalletContext.Provider>;
}

export function useWallet(): WalletContextValue {
  const value = useContext(WalletContext);
  if (!value) throw new Error("useWallet needs a WalletProvider above it");
  return value;
}
