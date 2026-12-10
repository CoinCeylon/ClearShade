import type { PublicDeployments } from "@/lib/chain/deployments";

import { json } from "./helpers";

/*
 * Plutus data in Koios's JSON form, built from the same constants as the contract tests
 * (contracts/cardano/lib/clearshade/fixtures.ak), so a decoder here is checked against the values
 * the validators are checked against.
 */

type Data = unknown;
export const constr = (constructor: number, ...fields: Data[]): Data => ({ constructor, fields });
export const int = (value: number): Data => ({ int: value });
export const bytes = (hex: string): Data => ({ bytes: hex });
export const list = (...items: Data[]): Data => ({ list: items });
export const map = (...entries: [Data, Data][]): Data => ({ map: entries.map(([k, v]) => ({ k, v })) });

/** `first`, zeros, then `last`: the shape of every key and hash in fixtures.ak. */
const padded = (first: string, last: string, length: number) =>
  first + "00".repeat(length - (first.length + last.length) / 2) + last;

export const CARRIER = padded("ca", "01", 28);
export const EXPORTER = padded("e1", "02", 28);
export const IMPORTER = padded("1e", "03", 28);
export const LENDER = padded("1d", "04", 28);
export const BANK_C = padded("bc", "05", 28);
export const ADMINS = [padded("ad", "11", 28), padded("ad", "12", 28), padded("ad", "13", 28)];

export const REGISTRY_POLICY = padded("", "0a01", 28);
export const DEPOSIT_POLICY = padded("", "0a02", 28);
export const TITLE_POLICY = padded("", "0a03", 28);

export const BL_COMMITMENT = padded("b1", "01", 32);
export const DOC_COMMITMENT = padded("d0", "02", 32);
export const CLAIM_COMMITMENT = padded("c1", "03", 32);
export const REPORT_HASH = padded("4e", "04", 32);
export const TERMS_HASH = padded("74", "05", 32);
export const TITLE_ID = padded("71", "07", 32);

export const ENFORCEABLE_AFTER = 1_797_465_600_000;
export const LISTING_EXPIRES_AT = 1_797_120_000_000;
export const PRICE = 48_500_000_000;
export const LENDER_AMOUNT = 30_000_000_000;

/** "DEMO" */
export const DEMO_CODE = "44454d4f";
/** "registry" */
export const REGISTRY_NAME = "7265676973747279";

// Test-network addresses in form only; nothing is deployed at them.
export const TITLE_ADDRESS = "addr_test1wzpaveyshpnq5fn0ke3uxd329tgd509445eeqd3s2pzmk0qg9xn5l";
export const REGISTRY_ADDRESS = "addr_test1wpaveyshpnq5fn0ke3uxd329tgd509445eeqd3s2pzmk0qgz9xn5";
export const OTHER_ADDRESS = "addr_test1wqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq";

export const DEPLOYED: PublicDeployments = {
  network: "preprod",
  registry: { policyId: REGISTRY_POLICY, assetName: REGISTRY_NAME, address: REGISTRY_ADDRESS },
  title: { policyId: TITLE_POLICY, address: TITLE_ADDRESS },
  deposit: { policyId: DEPOSIT_POLICY, assetName: "745553442d44" },
};
export const NOTHING_DEPLOYED: PublicDeployments = {
  network: "preprod",
  registry: null,
  title: null,
  deposit: null,
};

const some = (value: Data) => constr(0, value);
const none = constr(1);

export const pledgeData = constr(
  0,
  bytes(LENDER),
  bytes(CLAIM_COMMITMENT),
  bytes(REPORT_HASH),
  int(ENFORCEABLE_AFTER),
);
export const atomicSwap = constr(0, int(PRICE), int(LENDER_AMOUNT));
export const bankConfirmed = constr(1, bytes(BANK_C), bytes(TERMS_HASH));
export const saleTerms = (settlement: Data) =>
  constr(0, bytes(IMPORTER), int(LISTING_EXPIRES_AT), settlement);

export const STATUS = {
  active: constr(0),
  pledged: constr(1, pledgeData),
  listedSwap: constr(2, none, saleTerms(atomicSwap)),
  listedPledgedSwap: constr(2, some(pledgeData), saleTerms(atomicSwap)),
  listedBank: constr(2, none, saleTerms(bankConfirmed)),
  listedPledgedBank: constr(2, some(pledgeData), saleTerms(bankConfirmed)),
} as const;

export const titleData = (status: Data = STATUS.active, carrier = CARRIER, holder = EXPORTER): Data =>
  constr(0, int(1), bytes(carrier), bytes(BL_COMMITMENT), bytes(DOC_COMMITMENT), bytes(holder), status);

export const registryData = (carriers: [string, string][] = [[CARRIER, DEMO_CODE]]): Data =>
  constr(
    0,
    int(1),
    map(...carriers.map(([key, code]): [Data, Data] => [bytes(key), bytes(code)])),
    list(bytes(LENDER), bytes(BANK_C)),
    list(...ADMINS.map(bytes)),
    int(2),
  );

/** One unspent output as Koios's `asset_utxos` returns it with `_extended: true`. */
export function utxo(
  token: { policyId: string; assetName: string },
  address: string,
  /** Null for an output with no inline datum. */
  datum: Data,
  overrides: { txHash?: string; quantity?: string } = {},
) {
  return {
    tx_hash: overrides.txHash ?? "9d".repeat(32),
    tx_index: 0,
    address,
    value: "2000000",
    stake_address: null,
    payment_cred: "83".repeat(28),
    epoch_no: 330,
    block_height: 5508900,
    block_time: 1796820397,
    datum_hash: "b3".repeat(32),
    inline_datum: datum === null ? null : { bytes: "d87980", value: datum },
    reference_script: null,
    asset_list: [
      {
        decimals: 0,
        quantity: overrides.quantity ?? "1",
        policy_id: token.policyId,
        asset_name: token.assetName,
        fingerprint: "asset1q4lf4s2f8fank9vc6gs02sddp32z9w0w580xx3",
      },
    ],
    is_spent: false,
  };
}

export const TITLE_TOKEN = { policyId: TITLE_POLICY, assetName: TITLE_ID };
export const REGISTRY_TOKEN = { policyId: REGISTRY_POLICY, assetName: REGISTRY_NAME };

export const titleUtxo = (status?: Data, carrier?: string) =>
  utxo(TITLE_TOKEN, TITLE_ADDRESS, titleData(status, carrier));
export const registryUtxo = (carriers?: [string, string][]) =>
  utxo(REGISTRY_TOKEN, REGISTRY_ADDRESS, registryData(carriers), { txHash: "5e".repeat(32) });

export const BLOCK = 5508921;
export const tipAnswer = () =>
  json(200, [
    { hash: "72".repeat(32), epoch_no: 330, block_height: BLOCK, block_no: BLOCK, block_time: 1796820862 },
  ]);

/** One output as Koios's `tx_info` lists it among a transaction's inputs and outputs. */
export function txOutput(
  token: { policyId: string; assetName: string } | null,
  address: string,
  /** Null for an output with no inline datum. */
  datum: Data,
  overrides: { txHash?: string; txIndex?: number; quantity?: string } = {},
) {
  return {
    value: "2000000",
    tx_hash: overrides.txHash ?? "9d".repeat(32),
    tx_index: overrides.txIndex ?? 0,
    asset_list: token
      ? [
          {
            decimals: 0,
            quantity: overrides.quantity ?? "1",
            policy_id: token.policyId,
            asset_name: token.assetName,
            fingerprint: "asset1q4lf4s2f8fank9vc6gs02sddp32z9w0w580xx3",
          },
        ]
      : [],
    datum_hash: datum === null ? null : "b3".repeat(32),
    stake_addr: null,
    inline_datum: datum === null ? null : { bytes: "d87980", value: datum },
    payment_addr: { cred: "83".repeat(28), bech32: address },
    reference_script: null,
  };
}

/** The title's output at the title contract, in a given state and hand. */
export const titleOutput = (status?: Data, holder?: string) =>
  txOutput(TITLE_TOKEN, TITLE_ADDRESS, titleData(status, CARRIER, holder));
/** An output that only pays fees or change: no token, no datum. */
export const plainOutput = () => txOutput(null, OTHER_ADDRESS, null, { txIndex: 1 });

export const titleMint = (quantity: string) => [
  {
    decimals: 0,
    quantity,
    policy_id: TITLE_POLICY,
    asset_name: TITLE_ID,
    fingerprint: "asset1q4lf4s2f8fank9vc6gs02sddp32z9w0w580xx3",
  },
];

/** A transaction's hash made from a short tag, so tests can tell transactions apart. */
export const txHashOf = (tag: number) => tag.toString(16).padStart(2, "0").repeat(32);

/** One transaction as Koios's `tx_info` returns it through the relay. */
export function txInfoRow(
  tag: number,
  parts: { inputs?: unknown[]; outputs?: unknown[]; minted?: unknown[]; blockIndex?: number } = {},
) {
  return {
    tx_hash: txHashOf(tag),
    block_height: 5508000 + tag,
    tx_timestamp: 1796800000 + tag * 600,
    tx_block_index: parts.blockIndex ?? 0,
    inputs: parts.inputs ?? [plainOutput()],
    outputs: parts.outputs ?? [],
    assets_minted: parts.minted ?? [],
  };
}

/** The same transaction as Koios's `asset_txs` lists it. */
export const assetTxRow = (tag: number) => ({
  tx_hash: txHashOf(tag),
  epoch_no: 330,
  block_height: 5508000 + tag,
  block_time: 1796800000 + tag * 600,
});

/**
 * The life of the demo title: issued to the exporter, pledged, listed for the importer, and sold
 * to the importer in an atomic swap. Oldest first; Koios answers newest first.
 */
export const DEMO_LIFE = [
  txInfoRow(1, { outputs: [titleOutput()], minted: titleMint("1") }),
  txInfoRow(2, { inputs: [titleOutput()], outputs: [titleOutput(STATUS.pledged)] }),
  txInfoRow(3, { inputs: [titleOutput(STATUS.pledged)], outputs: [titleOutput(STATUS.listedPledgedSwap)] }),
  txInfoRow(4, {
    inputs: [titleOutput(STATUS.listedPledgedSwap)],
    outputs: [titleOutput(STATUS.active, IMPORTER)],
  }),
];
/** The surrender that retires the title: the importer's active title is spent and its token burned. */
export const SURRENDER = txInfoRow(5, {
  inputs: [titleOutput(STATUS.active, IMPORTER)],
  outputs: [plainOutput()],
  minted: titleMint("-1"),
});

type TxRow = ReturnType<typeof txInfoRow>;

/** The relay routes, answering with the given unspent outputs and, for the history, transactions. */
export const chainRoutes = (utxos: unknown[], history: TxRow[] = []) => ({
  "GET /api/chain/tip": tipAnswer(),
  "POST /api/chain/asset_utxos": json(200, utxos),
  "GET /api/chain/asset_txs": json(
    200,
    history.map((tx) => assetTxRow(Number.parseInt(tx.tx_hash.slice(0, 2), 16))).reverse(),
  ),
  // Koios answers for the hashes it is asked about, in no promised order.
  "POST /api/chain/tx_info": ({ body }: { body: unknown }) => {
    const asked = new Set((body as { _tx_hashes: string[] })._tx_hashes);
    return json(
      200,
      history.filter((tx) => asked.has(tx.tx_hash)),
    );
  },
});
