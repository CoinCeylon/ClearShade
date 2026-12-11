import { useEffect, type ReactElement, type ReactNode } from "react";

import { bytesToHex } from "@/lib/cardano/cbor";
import { encodeTitleDatum, type BodyToWrite } from "@/lib/cardano/write";
import type { TitleDatum } from "@/lib/chain/title-datum";
import { useWallet, WalletProvider } from "@/lib/wallet/provider";

import {
  buyTx,
  DEPOSIT,
  EXPIRES_AT,
  listedDatum,
  TITLE_ADDRESS,
  TITLE_ID,
  TITLE_POLICY,
  TITLE_UTXO,
  VALID_UNTIL,
} from "./buy-fixtures";
import { PAYMENT_KEY, TEST_ADDRESS_HEX, TX_A } from "./fake-cip30";
import { fakeConnector, knownTx, type FakeHandle } from "./fake-connector";
import { json, renderApp } from "./helpers";
import { surrenderTx } from "./surrender-fixtures";

/* What the tests of the importer's Offers and pay pages share. Every name and figure is made up. */

export const OFFER_ID = "listing-swap-1";
export const BUY_TX_ID = "tx-buy-1";
export const BILL = "SOLU2612050023";

/** A Mode B offer to the test wallet's key, as the platform states it. */
export function offer(change: Record<string, unknown> = {}) {
  return {
    id: OFFER_ID,
    titleId: TITLE_ID,
    blNumber: BILL,
    settlement: "atomic_swap",
    status: "open",
    pledged: true,
    buyer: { name: "Hanse Tea Import", keyHash: PAYMENT_KEY },
    seller: { name: "Ceylon Leaf Exports" },
    price: "50000",
    lenderAmount: "35000",
    createdAt: "2026-12-09T08:00:00.000Z",
    expiresAt: new Date(EXPIRES_AT).toISOString(),
    ...change,
  };
}

/** A Mode A offer: paid through the importer's bank, with only a hash of the terms on Cardano. */
export function bankOffer(change: Record<string, unknown> = {}) {
  const rest = Object.fromEntries(
    Object.entries(offer()).filter(([name]) => name !== "price" && name !== "lenderAmount"),
  );
  return {
    ...rest,
    id: "listing-bank-1",
    titleId: "5d".repeat(32),
    blNumber: "SOLU2612040017",
    settlement: "bank_confirmed",
    pledged: false,
    // As the API names a bank: the display name carries the city.
    buyerBank: { id: "bank-c", name: "Bank C (Hamburg)" },
    termsHash: "e8".repeat(32),
    ...change,
  };
}

export const importerSession = () =>
  json(200, {
    user: { id: "demo-importer", name: "Jonas Weber", email: "jonas@hanse-tea.example" },
    organisation: { id: "5e7e0d1b-0003-4000-8000-000000000003", name: "Hanse Tea Import" },
    role: "importer",
    csrfToken: "csrf-1",
    demoMode: true,
  });

/** The answers every importer page needs before its own: the session, and Preprod knowing the wallet. */
export const walletRoutes = () => ({
  "GET /v1/auth/session": importerSession(),
  "POST /api/chain/tx_info": json(200, [knownTx(TX_A)]),
});

/** What the stand-in says Cardano holds of the title: by default, the listing the fixtures' Buy answers. */
export const chainRecord = (datum: TitleDatum = listedDatum(), change: Record<string, unknown> = {}) =>
  json(200, {
    title: { policyId: TITLE_POLICY, address: TITLE_ADDRESS },
    deposit: DEPOSIT,
    utxo: TITLE_UTXO,
    datum: bytesToHex(encodeTitleDatum(datum)),
    ...change,
  });
export const CHAIN_TITLE = `GET /v1/demo/chain/titles/${TITLE_ID}`;

/**
 * The fixtures' Buy, with its collateral change sent to the one address the fake wallet has. `change`
 * then has its way with it: that is how a test makes a transaction the check must refuse.
 */
export function builtBuy(change?: (body: BodyToWrite) => void) {
  return {
    transactionId: BUY_TX_ID,
    unsignedTx: buyTx((body) => {
      body.collateralReturn = { address: TEST_ADDRESS_HEX, lovelace: 4_380_000n };
      change?.(body);
    }),
    validTo: new Date(VALID_UNTIL).toISOString(),
  };
}

export function buyTransaction(status: string, change: Record<string, unknown> = {}) {
  return {
    id: BUY_TX_ID,
    purpose: "buy",
    status,
    txHash: "f9".repeat(32),
    requiredSigners: [{ role: "buyer", signed: status !== "built" }],
    validTo: new Date(VALID_UNTIL).toISOString(),
    ...change,
  };
}

/* The titles the wallet's key holds, and their surrender */

export const SURRENDER_TX_ID = "tx-surrender-1";
export const HELD_TITLES = "GET /v1/titles";

/** A title the test wallet's key holds, as the platform states it: bought, active and free. */
export function heldTitle(change: Record<string, unknown> = {}) {
  return {
    id: TITLE_ID,
    status: "active",
    pledged: false,
    listed: false,
    blNumber: BILL,
    vessel: { name: "Serendib Pearl" },
    voyage: "047W",
    holder: {
      organisationId: "5e7e0d1b-0003-4000-8000-000000000003",
      name: "Hanse Tea Import",
      keyHash: PAYMENT_KEY,
    },
    issuedAt: "2026-12-01T06:00:00.000Z",
    issueTxHash: "aa".repeat(32),
    acquiredAt: "2026-12-09T09:30:00.000Z",
    ...change,
  };
}

export const REQUESTED = { id: "sr-1", requestedAt: "2026-12-10T07:00:00.000Z" };
export const APPROVED = { ...REQUESTED, approvedAt: "2026-12-10T07:30:00.000Z" };
/** The same title once the importer has asked, and once the carrier has approved. */
export const requestedTitle = (change: Record<string, unknown> = {}) =>
  heldTitle({ status: "surrender_requested", surrenderRequest: REQUESTED, ...change });
export const approvedTitle = (change: Record<string, unknown> = {}) =>
  heldTitle({ status: "surrender_requested", surrenderRequest: APPROVED, ...change });

/** The fixtures' Surrender as the platform answers with it, after `change` has had its way with it. */
export function builtSurrender(change?: (body: BodyToWrite) => void) {
  return {
    transactionId: SURRENDER_TX_ID,
    unsignedTx: surrenderTx(change),
    validTo: new Date(VALID_UNTIL).toISOString(),
  };
}

export function surrenderTransaction(status: string, change: Record<string, unknown> = {}) {
  return {
    id: SURRENDER_TX_ID,
    purpose: "surrender",
    status,
    txHash: "f8".repeat(32),
    requiredSigners: [
      { role: "holder", signed: status !== "built" },
      { role: "carrier", signed: true },
      { role: "fee sponsor", signed: status !== "built" && status !== "signed" },
    ],
    validTo: new Date(VALID_UNTIL).toISOString(),
    ...change,
  };
}

/** Connects the first fake wallet as soon as the page is up, as a returning importer's page would be. */
function Connect({ walletId, children }: { walletId: string; children: ReactNode }) {
  const { connect } = useWallet();
  useEffect(() => {
    void connect(walletId);
  }, [connect, walletId]);
  return children;
}

/** Renders an importer page with a fake wallet in place of the extension; `connected: false` leaves it unconnected. */
export function renderWithWallet(ui: ReactElement, wallets: Record<string, FakeHandle>, connected = true) {
  const fake = fakeConnector(wallets);
  const [walletId] = Object.keys(wallets);
  const view = renderApp(
    <WalletProvider connector={fake.connector}>
      {connected && walletId !== undefined ? <Connect walletId={walletId}>{ui}</Connect> : ui}
    </WalletProvider>,
  );
  return { ...fake, ...view };
}
