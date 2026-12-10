import { vi } from "vitest";

/*
 * A fake CIP-30 wallet for tests: the object a wallet extension puts at `window.cardano.<name>`.
 * It lives under test/ and is never part of the app. Every key hash, address and transaction hash
 * here is made up; no private key exists for any of them, and the signatures are filler bytes.
 *
 * It speaks the wire format a real extension speaks (addresses as hexadecimal bytes, balances and
 * unspent outputs as CBOR), so the tests run the real Mesh 1.9.2 `BrowserWallet` against it.
 */

const hex = (byte: string, bytes: number) => byte.repeat(bytes);

export const PAYMENT_KEY = hex("a1", 28);
export const OTHER_PAYMENT_KEY = hex("b2", 28);
export const STAKE_KEY = hex("c3", 28);
export const SCRIPT_HASH = hex("d4", 28);

/** Address bytes: a header (type in the high half, network in the low half), then the two hashes. */
export const TEST_ADDRESS_HEX = `00${PAYMENT_KEY}${STAKE_KEY}`;
export const OTHER_ADDRESS_HEX = `00${OTHER_PAYMENT_KEY}${STAKE_KEY}`;
export const MAINNET_ADDRESS_HEX = `01${PAYMENT_KEY}${STAKE_KEY}`;
/** Type 1: a script controls the payment part. */
export const SCRIPT_ADDRESS_HEX = `10${SCRIPT_HASH}${STAKE_KEY}`;

/** The same addresses in Bech32, as Mesh gives them back. Held equal to the bytes in wallet-mesh.test.ts. */
export const TEST_ADDRESS =
  "addr_test1qzs6rgdp5xs6rgdp5xs6rgdp5xs6rgdp5xs6rgdp5xs6rgwrc0pu8s7rc0pu8s7rc0pu8s7rc0pu8s7rc0pu8s7rc0psjzfkzg";
export const OTHER_ADDRESS =
  "addr_test1qzet9v4jk2et9v4jk2et9v4jk2et9v4jk2et9v4jk2et9vkrc0pu8s7rc0pu8s7rc0pu8s7rc0pu8s7rc0pu8s7rc0pszmdlqt";
export const MAINNET_ADDRESS =
  "addr1qxs6rgdp5xs6rgdp5xs6rgdp5xs6rgdp5xs6rgdp5xs6rgwrc0pu8s7rc0pu8s7rc0pu8s7rc0pu8s7rc0pu8s7rc0ps355kwh";
export const SCRIPT_ADDRESS =
  "addr_test1zr2df4x56n2df4x56n2df4x56n2df4x56n2df4x56n2df4xrc0pu8s7rc0pu8s7rc0pu8s7rc0pu8s7rc0pu8s7rc0psdn8584";
/** The payment key alone, with no stake part. */
export const ENTERPRISE_ADDRESS = "addr_test1vzs6rgdp5xs6rgdp5xs6rgdp5xs6rgdp5xs6rgdp5xs6rggfw5wvl";

export const TX_A = hex("11", 32);
export const TX_B = hex("22", 32);

/* A CBOR encoder for the few shapes a wallet answers with. */

function head(major: number, value: number | bigint): string {
  const n = BigInt(value);
  const m = major << 5;
  if (n < 24n) return (m | Number(n)).toString(16).padStart(2, "0");
  if (n < 0x100n) return (m | 24).toString(16) + n.toString(16).padStart(2, "0");
  if (n < 0x10000n) return (m | 25).toString(16) + n.toString(16).padStart(4, "0");
  if (n < 0x100000000n) return (m | 26).toString(16) + n.toString(16).padStart(8, "0");
  return (m | 27).toString(16) + n.toString(16).padStart(16, "0");
}
const uint = (value: number | bigint) => head(0, value);
const bytes = (value: string) => head(2, value.length / 2) + value;
const array = (...items: string[]) => head(4, items.length) + items.join("");
const map = (...entries: [string, string][]) =>
  head(5, entries.length) + entries.map(([key, value]) => key + value).join("");

export type FakeAsset = { policyId: string; assetName: string; quantity: number | bigint };

/** A CBOR value: lovelace alone, or lovelace with tokens. */
export function value(lovelace: number | bigint, assets: FakeAsset[] = []): string {
  if (assets.length === 0) return uint(lovelace);
  const policies = [...new Set(assets.map((asset) => asset.policyId))];
  return array(
    uint(lovelace),
    map(
      ...policies.map((policyId): [string, string] => [
        bytes(policyId),
        map(
          ...assets
            .filter((asset) => asset.policyId === policyId)
            .map((asset): [string, string] => [bytes(asset.assetName), uint(asset.quantity)]),
        ),
      ]),
    ),
  );
}

/** A CBOR unspent output: [[transaction, index], [address, value]]. */
export function utxo(txHash: string, index: number, addressHex: string, cborValue: string): string {
  return array(array(bytes(txHash), uint(index)), array(bytes(addressHex), cborValue));
}

export type FakeWalletOptions = {
  name?: string;
  icon?: string;
  networkId?: number;
  addressHex?: string;
  lovelace?: number | bigint;
  assets?: FakeAsset[];
  /** The transactions the wallet says it holds outputs of. */
  txHashes?: string[];
  /** What `enable` throws, if anything: `{ code: -3 }` is a user who said no. */
  enableError?: unknown;
};

/** A picture carried in the address itself, as extensions give. */
export const ICON = "data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciLz4=";

/**
 * The fake wallet. `state` can be changed at any time, as a user changes account or network in the
 * extension; `api` holds the spies, so a test can see what the app asked the wallet for.
 */
export function fakeWallet(options: FakeWalletOptions = {}) {
  const state = {
    networkId: options.networkId ?? 0,
    addressHex: options.addressHex ?? TEST_ADDRESS_HEX,
    lovelace: options.lovelace ?? 200_000_000,
    assets: options.assets ?? [],
    txHashes: options.txHashes ?? [TX_A],
    enableError: options.enableError,
    /** Thrown by the next read of the wallet, as a locked wallet does. */
    locked: false,
  };
  /** An extension refuses with a plain object of a code and a text, not with an Error. */
  const refusal = (reason: unknown) => vi.fn<() => Promise<never>>().mockRejectedValue(reason)();
  /** A read of the wallet: a locked wallet refuses it. */
  const read = <T>(answer: () => T) =>
    vi.fn((): Promise<T> =>
      state.locked ? refusal({ code: -2, info: "the wallet is locked" }) : Promise.resolve(answer()),
    );

  const api = {
    getNetworkId: read(() => state.networkId),
    getChangeAddress: read(() => state.addressHex),
    getUsedAddresses: vi.fn(() => Promise.resolve([state.addressHex])),
    getUnusedAddresses: vi.fn(() => Promise.resolve<string[]>([])),
    getRewardAddresses: vi.fn(() => Promise.resolve<string[]>([])),
    getBalance: read(() => value(state.lovelace, state.assets)),
    getUtxos: vi.fn(() =>
      Promise.resolve(
        state.txHashes.map((txHash, index) => utxo(txHash, index, state.addressHex, value(2_000_000))),
      ),
    ),
    getCollateral: vi.fn(() => Promise.resolve<string[]>([])),
    signTx: vi.fn<(tx: string, partial?: boolean) => Promise<string>>(() => Promise.resolve("a0")),
    signData: vi.fn<(address: string, payload: string) => Promise<{ signature: string; key: string }>>(() =>
      Promise.resolve({ signature: hex("5a", 70), key: hex("6b", 42) }),
    ),
  };

  const entry = {
    name: options.name ?? "Lace",
    icon: options.icon ?? ICON,
    apiVersion: "0.1.0",
    isEnabled: vi.fn(() => Promise.resolve(false)),
    enable: vi.fn(() =>
      state.enableError !== undefined ? refusal(state.enableError) : Promise.resolve(api),
    ),
  };

  return { state, api, entry };
}

export type FakeWallet = ReturnType<typeof fakeWallet>;

/** Puts wallets where extensions put them. `vi.unstubAllGlobals()` in test/setup.ts removes them. */
export function installWallets(wallets: Record<string, FakeWallet>): void {
  vi.stubGlobal(
    "cardano",
    Object.fromEntries(Object.entries(wallets).map(([id, wallet]) => [id, wallet.entry])),
  );
}
