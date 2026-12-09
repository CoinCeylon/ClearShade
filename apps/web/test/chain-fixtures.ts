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
  listedPledgedBank: constr(2, some(pledgeData), saleTerms(bankConfirmed)),
} as const;

export const titleData = (status: Data = STATUS.active, carrier = CARRIER): Data =>
  constr(0, int(1), bytes(carrier), bytes(BL_COMMITMENT), bytes(DOC_COMMITMENT), bytes(EXPORTER), status);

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

/** The two relay routes, answering with the given outputs. */
export const chainRoutes = (utxos: unknown[]) => ({
  "GET /api/chain/tip": tipAnswer(),
  "POST /api/chain/asset_utxos": json(200, utxos),
});
