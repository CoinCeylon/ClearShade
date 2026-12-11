import { bech32Encode, testAddressBytes } from "@/lib/cardano/address";
import {
  asArray,
  asBytes,
  asNumberedMap,
  asSet,
  bytesToHex,
  CborError,
  decodeCbor,
  hexToBytes,
} from "@/lib/cardano/cbor";
import { preprodSlotAt } from "@/lib/cardano/slots";
import { encodeTitleDatum, encodeTransaction, type OutputToWrite } from "@/lib/cardano/write";
import type { Pledge, TitleDatum, TitleStatus } from "@/lib/chain/title-datum";

import {
  approveSurrender,
  awaitsWallet,
  confirmedAt,
  COUNTERPARTY_AFTER,
  DAY,
  fakeHash,
  holderKey,
  isFinal,
  iso,
  ORGANISATIONS,
  startTx,
  statusOf,
  store,
  summary,
  witnessed,
  type Store,
  type StoredListing,
  type StoredTitle,
  type StoredTx,
  type SurrenderOutcome,
  type Viewer,
} from "./store";
import { listingStatus, listingView } from "./trade";
import { paymentKeyHashOf } from "./wallet";

/*
 * STAND-IN for what the importer does with its own wallet (issue #47): the offers addressed to
 * the wallet's key, the Buy transaction for the wallet to sign, the titles the wallet's key holds,
 * their surrender, and the wallet's witness. Delete with the rest of this folder when #43, #38 and
 * #32 are merged.
 *
 * Nothing here is on Cardano. So that the importer's check can still be tried, the stand-in also
 * answers for the chain: `chainTitle` gives a title's output and datum as Cardano would hold
 * them. The web app asks it only while no API is configured, and says on the page that it did.
 * The transactions built here spend outputs that do not exist, so no chain would accept one.
 *
 * What it does NOT do: it does not verify the wallet's signature. It checks that the witness set
 * is CBOR holding at least one key and signature of the right lengths.
 */

type Refused<Reason extends string> = { ok: false; reason: Reason; detail: string };
type Outcome<Answer, Reason extends string> = { ok: true; answer: Answer } | Refused<Reason>;
const refuse = <Reason extends string>(reason: Reason, detail: string): Refused<Reason> => ({
  ok: false,
  reason,
  detail,
});

const KEY_HASH = /^[0-9a-f]{56}$/;
const onlyImporter = (viewer: Viewer) =>
  viewer.role === "importer" ? undefined : refuse("forbidden", "Only an importer does this.");

/* The stand-in's own "deployment": made-up contracts, in the form of real ones. */

const titlePolicy = fakeHash("title-script").slice(0, 56);
export const STAND_IN_CHAIN = {
  title: {
    policyId: titlePolicy,
    // Type 7: the script alone, on a test network.
    address: bech32Encode("addr_test", hexToBytes(`70${titlePolicy}`)),
  },
  deposit: { policyId: fakeHash("deposit-script").slice(0, 56), assetName: "745553442d44" },
};

export const carrierKey = fakeHash("carrier-key").slice(0, 56);
const lenderKey = (title: StoredTitle) => fakeHash(`lender-key:${title.id}`).slice(0, 56);
export const bankKey = (bankId: string) => fakeHash(`bank-key:${bankId}`).slice(0, 56);
/** The output that holds the title now: another one after each change to the title. */
const utxoOf = (title: StoredTitle) => ({
  txHash: fakeHash(`${title.id}:utxo:${title.history.length}`),
  index: 0,
});

/** The listing that is on Cardano now, if one is. */
function listedNow(title: StoredTitle): StoredListing | undefined {
  const listing = title.listings.at(-1);
  return listing?.listed && !listing.cancelledAt && !listing.soldAt ? listing : undefined;
}

function pledgeOf(title: StoredTitle): Pledge | null {
  if (!title.pledged) return null;
  return {
    lender: lenderKey(title),
    claimCommitment: fakeHash(`${title.id}:claim`),
    reportHash: fakeHash(`${title.id}:report`),
    // Rounded up to a whole week, as the contract has it (DESIGN §5.4).
    enforceableAfter: Math.ceil((title.issue.builtAt + 30 * DAY) / (7 * DAY)) * 7 * DAY,
  };
}

/** The title's datum as the title contract would hold it (DESIGN §5.4). */
function datumOf(title: StoredTitle): TitleDatum {
  const pledge = pledgeOf(title);
  const listing = listedNow(title);
  let status: TitleStatus = pledge ? { kind: "Pledged", pledge } : { kind: "Active" };
  if (listing)
    status = {
      kind: "Listed",
      pledge,
      terms: {
        buyer: holderKey(listing.buyer),
        expiresAt: listing.expiresAt,
        settlement:
          listing.settlement === "atomic_swap"
            ? {
                kind: "AtomicSwap",
                price: Number(listing.price ?? 0),
                lenderAmount: Number(listing.lenderAmount ?? 0),
              }
            : {
                kind: "BankConfirmed",
                buyerBank: bankKey(listing.buyerBank?.id ?? ""),
                termsHash: listing.termsHash ?? fakeHash(`${listing.id}:terms`),
              },
      },
    };
  return {
    version: 1,
    carrier: carrierKey,
    blCommitment: fakeHash(`${title.id}:bl`),
    docCommitment: fakeHash(`${title.id}:doc`),
    holder: holderKey(title.holder),
    status,
  };
}

/** `GET /v1/demo/chain/titles/{id}`: what Cardano would say about a stand-in title. Public there, so public here. */
export function chainTitle(titleId: string) {
  const now = Date.now();
  const title = store().titles.find((candidate) => candidate.id === titleId);
  if (!title) return undefined;
  const status = statusOf(title, now);
  // Not minted yet, or burned: no output holds the token.
  if (status === "issuing" || status === "retired") return undefined;
  return {
    ...STAND_IN_CHAIN,
    utxo: utxoOf(title),
    datum: bytesToHex(encodeTitleDatum(datumOf(title))),
  };
}

/* Offers */

/** The organisation that offered the title: its holder, or its last holder once the sale is done. */
function sellerOf(title: StoredTitle, listing: StoredListing): string | undefined {
  const id = listing.soldAt ? title.formerHolders.at(-1) : title.holder.id;
  return Object.values(ORGANISATIONS).find((organisation) => organisation.id === id)?.name;
}

/** A listing as its buyer sees it. The bill number is given only to the organisation it is offered to. */
function offerView(viewer: Viewer, title: StoredTitle, listing: StoredListing, now: number) {
  const { blNumber, ...view } = listingView(title, listing, now);
  const seller = sellerOf(title, listing);
  const buyTx = listing.buyTx;
  const paidAt = paymentConfirmedAt(listing, now);
  return {
    ...view,
    ...(listing.buyer.id === viewer.organisationId ? { blNumber } : {}),
    ...(seller ? { seller: { name: seller } } : {}),
    // The Buy this wallet signed, or the one it may still sign.
    ...(buyTx && (!awaitsWallet(buyTx) || !isFinal(buyTx, now)) ? { buyTransactionId: buyTx.id } : {}),
    ...(paidAt !== undefined ? { paymentConfirmedAt: iso(paidAt) } : {}),
  };
}

/**
 * Mode A: when the importer's bank said the payment was made. The stand-in bank says so by itself
 * a moment after the listing is on Cardano, and never later than the seller's own confirmation.
 */
function paymentConfirmedAt(listing: StoredListing, now: number): number | undefined {
  if (listing.settlement !== "bank_confirmed" || !listing.listed || !listing.listTx) return undefined;
  const at = Math.min(
    confirmedAt(listing.listTx) + COUNTERPARTY_AFTER,
    listing.fundsConfirmedAt ?? Number.POSITIVE_INFINITY,
  );
  return now >= at ? at : undefined;
}

/** Whether a listing is the viewer's to read as a buyer: offered to its organisation, or to a bare key. */
const offeredTo = (viewer: Viewer, listing: StoredListing) =>
  listing.buyer.id === viewer.organisationId || listing.buyer.id.startsWith("key:");

/** `GET /v1/listings?buyer=<keyHash>`: the listings on Cardano addressed to this key, newest first. */
export function listOffers(
  viewer: Viewer,
  keyHash: string | null,
): Outcome<{ items: ReturnType<typeof offerView>[] }, "forbidden" | "invalid"> {
  const refused = onlyImporter(viewer);
  if (refused) return refused;
  if (keyHash === null || !KEY_HASH.test(keyHash))
    return refuse("invalid", "The buyer is a payment key hash.");
  const now = Date.now();
  const rows: { at: number; item: ReturnType<typeof offerView> }[] = [];
  for (const title of store().titles)
    for (const listing of title.listings) {
      // A listing that is not on Cardano yet is not an offer, and a cancelled one no longer is.
      if (!listing.listed || listing.cancelledAt) continue;
      if (!offeredTo(viewer, listing) || holderKey(listing.buyer) !== keyHash) continue;
      rows.push({ at: listing.createdAt, item: offerView(viewer, title, listing, now) });
    }
  return { ok: true, answer: { items: rows.sort((a, b) => b.at - a.at).map((row) => row.item) } };
}

function offer(viewer: Viewer, listingId: string) {
  for (const title of store().titles) {
    const listing = title.listings.find((candidate) => candidate.id === listingId);
    if (listing) return listing.listed && offeredTo(viewer, listing) ? { title, listing } : undefined;
  }
  return undefined;
}

/** `GET /v1/listings/{id}` for an importer. */
export function findOffer(viewer: Viewer, listingId: string) {
  const found = offer(viewer, listingId);
  return found ? offerView(viewer, found.title, found.listing, Date.now()) : undefined;
}

/* The Buy transaction */

const TX_LIFE = 10 * 60_000;
const MAX_USED_ADDRESSES = 50;

/** A transaction for the importer's wallet to check and sign. */
type WalletTx = { transactionId: string; unsignedTx: string; validTo: string };
/** As the API answers (#43): the transaction and its hash. What it pays is read from its bytes, not told. */
type BuyAnswer = WalletTx & { txHash: string };

/** `POST /v1/listings/{id}/buy-transaction`: the Buy for the importer's wallet to check and sign. */
export function buildBuy(
  viewer: Viewer,
  listingId: string,
  body: Record<string, unknown>,
): Outcome<BuyAnswer, "forbidden" | "invalid" | "not-found" | "state" | "busy"> {
  const refused = onlyImporter(viewer);
  if (refused) return refused;
  const { changeAddress } = body;
  // As the API: the change address, and the wallet's other addresses if it sends them. Nothing
  // else is taken: the wallet's outputs and its collateral are read from Cardano, never from here.
  const usedAddresses: unknown = body.usedAddresses ?? [];
  const buyer = typeof changeAddress === "string" ? paymentKeyHashOf(changeAddress) : undefined;
  const change = typeof changeAddress === "string" ? testAddressBytes(changeAddress) : undefined;
  if (
    buyer === undefined ||
    change === undefined ||
    Object.keys(body).some((name) => name !== "changeAddress" && name !== "usedAddresses") ||
    !Array.isArray(usedAddresses) ||
    usedAddresses.length > MAX_USED_ADDRESSES ||
    !usedAddresses.every((address) => typeof address === "string" && testAddressBytes(address) !== undefined)
  )
    return refuse("invalid", "Expected the wallet's change address and its used addresses, on Preprod.");

  const data = store();
  const now = Date.now();
  const found = offer(viewer, listingId);
  // An offer to another key gets the same answer as no offer.
  if (!found || holderKey(found.listing.buyer) !== buyer) return refuse("not-found", "No such offer.");
  const { title, listing } = found;
  if (listing.settlement !== "atomic_swap" || listing.price === undefined)
    return refuse("state", "This sale is settled by the banks, not by a payment on Cardano.");
  const status = listingStatus(listing, now);
  if (status !== "open")
    return refuse("state", status === "expired" ? "The offer has expired." : "The offer is not open.");
  if (listing.buyTx && !awaitsWallet(listing.buyTx) && !isFinal(listing.buyTx, now))
    return refuse("busy", "A payment for this offer is already on its way to Cardano.");
  // The contract wants the Buy to end before the listing does (DESIGN §5.4).
  const validTo = Math.floor(Math.min(now + TX_LIFE, listing.expiresAt - 1000) / 1000) * 1000;
  if (validTo - now < 60_000) return refuse("state", "The offer expires too soon to pay for it.");

  const price = BigInt(listing.price);
  const lenderAmount = BigInt(listing.lenderAmount ?? "0");
  const sellerAmount = price - lenderAmount;
  const datum = datumOf(title);
  const changeHex = bytesToHex(change);
  const tusd = (quantity: bigint) => [{ ...STAND_IN_CHAIN.deposit, quantity }];
  const outputs: OutputToWrite[] = [
    {
      address: `70${STAND_IN_CHAIN.title.policyId}`,
      lovelace: 2_500_000n,
      assets: [{ policyId: STAND_IN_CHAIN.title.policyId, assetName: title.id, quantity: 1n }],
      inlineDatum: encodeTitleDatum({ ...datum, holder: buyer, status: { kind: "Active" } }),
    },
  ];
  // The lender's one-time key first, then the seller (DESIGN §7.2). Each as a key-only address.
  if (lenderAmount > 0n)
    outputs.push({ address: `60${lenderKey(title)}`, lovelace: 1_400_000n, assets: tusd(lenderAmount) });
  if (sellerAmount > 0n)
    outputs.push({ address: `60${datum.holder}`, lovelace: 1_400_000n, assets: tusd(sellerAmount) });
  outputs.push({ address: changeHex, lovelace: 94_287_655n });

  // Made-up outputs of the wallet: the stand-in has no chain to read real ones from.
  const walletTx = fakeHash(`wallet-utxo:${changeHex}`);
  const unsignedTx = encodeTransaction({
    inputs: [utxoOf(title), { txHash: walletTx, index: 0 }],
    outputs,
    fee: 412_345n,
    validUntil: BigInt(preprodSlotAt(validTo)),
    scriptDataHash: fakeHash(`${listing.id}:script-data`),
    collateral: [{ txHash: walletTx, index: 1 }],
    collateralReturn: { address: changeHex, lovelace: 4_381_482n },
    totalCollateral: 618_518n,
    requiredSigners: [buyer],
    referenceInputs: [{ txHash: fakeHash("title-reference-script"), index: 0 }],
  });

  const tx = startTx(data, "buy", now, {
    wallet: { unsignedTx, validTo, organisationId: viewer.organisationId, role: "buyer" },
  });
  listing.buyTx = tx;
  return {
    ok: true,
    answer: {
      transactionId: tx.id,
      unsignedTx,
      validTo: iso(validTo),
      txHash: tx.txHash,
    },
  };
}

/* The wallet's witness */

/** Whether this is a witness set with at least one key and signature of the right lengths. */
function looksLikeWitnessSet(hex: unknown): boolean {
  if (typeof hex !== "string" || hex.length > 20_000) return false;
  try {
    const keys = asNumberedMap(decodeCbor(hexToBytes(hex)), "witness set").get(0);
    const witnesses = asSet(keys, "key witnesses");
    return (
      witnesses.length > 0 &&
      witnesses.every((witness) => {
        const [key, signature, ...rest] = asArray(witness, "witness");
        return (
          rest.length === 0 &&
          asBytes(key, "key", 32).length === 32 &&
          asBytes(signature, "signature", 64).length === 64
        );
      })
    );
  } catch (error) {
    if (error instanceof CborError) return false;
    throw error;
  }
}

/** `POST /v1/transactions/{id}/witnesses`: the wallet's witness set for a transaction built for it. */
export function addWitness(
  viewer: Viewer,
  transactionId: string,
  body: Record<string, unknown>,
): Outcome<{ status: "signed" }, "not-found" | "invalid" | "expired"> {
  const tx: StoredTx | undefined = store().transactions.get(transactionId);
  // Someone else's transaction gets the same answer as none.
  if (!tx?.wallet || tx.wallet.organisationId !== viewer.organisationId)
    return refuse("not-found", "No such transaction.");
  if (!looksLikeWitnessSet(body.witnessSet))
    return refuse("invalid", "Expected witnessSet: the wallet's witness set, in hexadecimal.");
  // Sent twice: the first one stands.
  if (!awaitsWallet(tx)) return { ok: true, answer: { status: "signed" } };
  const now = Date.now();
  if (now >= tx.wallet.validTo)
    return refuse("expired", "The transaction's validity has ended. Ask for a fresh transaction.");
  witnessed(tx, now);
  return { ok: true, answer: { status: "signed" } };
}

/* The titles the wallet's key holds, and their surrender */

/** A title as its holder sees it in a list. */
function heldView(title: StoredTitle, now: number) {
  // The last time the title changed hands, or its issue if it never did.
  const acquired = title.history.findLast((entry) => entry.kind === "sold" || entry.kind === "transferred");
  const surrender = title.surrender;
  return {
    ...summary(title, now),
    acquiredAt: iso(acquired?.at ?? confirmedAt(title.issue)),
    // The surrender this wallet signed, or the one it may still sign.
    ...(surrender && (!awaitsWallet(surrender) || !isFinal(surrender, now))
      ? { surrenderTransactionId: surrender.id }
      : {}),
  };
}

/** `GET /v1/titles?holder=<keyHash>`: the titles this key holds, among the caller's organisation's. */
export function listHeldTitles(
  viewer: Viewer,
  keyHash: string | null,
): Outcome<{ items: ReturnType<typeof heldView>[] }, "invalid"> {
  if (keyHash === null || !KEY_HASH.test(keyHash))
    return refuse("invalid", "The holder is a payment key hash.");
  const now = Date.now();
  const items = store()
    .titles.filter(
      (title) =>
        title.holder.id === viewer.organisationId &&
        holderKey(title.holder) === keyHash &&
        statusOf(title, now) !== "issuing",
    )
    .map((title) => heldView(title, now));
  return { ok: true, answer: { items } };
}

function heldTitle(viewer: Viewer, titleId: string): StoredTitle | undefined {
  return store().titles.find(
    (candidate) => candidate.id === titleId && candidate.holder.id === viewer.organisationId,
  );
}

/** `POST /v1/titles/{id}/surrender` from the holder: asks the carrier to take the title back. */
export function requestSurrender(
  viewer: Viewer,
  titleId: string,
): Outcome<{ requestId: string; requestedAt: string }, "not-found" | "state"> {
  const title = heldTitle(viewer, titleId);
  // Someone else's title gets the same answer as none.
  if (!title) return refuse("not-found", "No such title.");
  const now = Date.now();
  const status = statusOf(title, now);
  const open = title.surrenderRequest;
  if (open && status === "surrender_requested")
    return { ok: true, answer: { requestId: open.id, requestedAt: iso(open.requestedAt) } };
  if (status !== "active" || title.transfer)
    return refuse("state", "Only an active title that is neither pledged nor listed can be surrendered.");
  const request = { id: `sr-${fakeHash(`${title.id}:sr:${now}`).slice(0, 10)}`, requestedAt: now };
  title.surrenderRequest = request;
  title.history.push({ kind: "surrender_requested", at: now });
  return { ok: true, answer: { requestId: request.id, requestedAt: iso(now) } };
}

export const sponsorKey = fakeHash("fee-sponsor-key").slice(0, 56);

/**
 * The Surrender for the holder's own wallet: it burns the title, and the fee sponsor pays for it
 * (DESIGN §5.5), so nothing of the wallet's is spent.
 */
function startSurrender(data: Store, title: StoredTitle, now: number): StoredTx {
  const validTo = Math.floor((now + TX_LIFE) / 1000) * 1000;
  const sponsor = `60${sponsorKey}`;
  const sponsorTx = fakeHash("fee-sponsor-utxo");
  const unsignedTx = encodeTransaction({
    inputs: [utxoOf(title), { txHash: sponsorTx, index: 0 }],
    // The ADA that was locked with the title goes back to the sponsor that paid for it.
    outputs: [{ address: sponsor, lovelace: 44_087_655n }],
    fee: 412_345n,
    validUntil: BigInt(preprodSlotAt(validTo)),
    mint: [{ policyId: STAND_IN_CHAIN.title.policyId, assetName: title.id, quantity: -1n }],
    scriptDataHash: fakeHash(`${title.id}:surrender-script-data`),
    collateral: [{ txHash: sponsorTx, index: 1 }],
    collateralReturn: { address: sponsor, lovelace: 4_381_482n },
    totalCollateral: 618_518n,
    requiredSigners: [holderKey(title.holder), carrierKey, sponsorKey],
    referenceInputs: [{ txHash: fakeHash("title-reference-script"), index: 0 }],
  });
  const tx = startTx(data, "surrender", now, {
    wallet: { unsignedTx, validTo, organisationId: title.holder.id, role: "holder" },
  });
  title.surrender = tx;
  return tx;
}

/**
 * `POST /v1/titles/{id}/surrender` from the carrier. A title held by custody is surrendered at
 * once, as before. A title held by a linked wallet waits for that wallet: the approval is kept,
 * and a Surrender is built for the wallet to sign.
 */
export function approveSurrenderFor(viewer: Viewer, titleId: string, requestId: unknown): SurrenderOutcome {
  const data = store();
  const title = data.titles.find(
    (candidate) => candidate.id === titleId && candidate.carrierOrg === viewer.organisationId,
  );
  if (!title || !data.wallets.has(title.holder.id)) return approveSurrender(viewer, titleId, requestId);

  if (title.surrender)
    return { ok: true, answer: { transactionId: title.surrender.id, txHash: title.surrender.txHash } };
  if (!title.surrenderRequest || title.surrenderRequest.id !== requestId)
    return { ok: false, reason: "no-request" };
  if (title.pledged || title.listed) return { ok: false, reason: "not-free" };
  const now = Date.now();
  title.surrenderRequest.approvedAt = now;
  const tx = startSurrender(data, title, now);
  return { ok: true, answer: { transactionId: tx.id, txHash: tx.txHash } };
}

/**
 * `POST /v1/titles/{id}/surrender-transaction`: the Surrender for the holder's wallet, once the
 * carrier has approved. The one still waiting for the wallet, or a fresh one if that has expired.
 */
export function buildSurrender(
  viewer: Viewer,
  titleId: string,
): Outcome<WalletTx, "not-found" | "state" | "busy"> {
  const data = store();
  const title = heldTitle(viewer, titleId);
  if (!title || !data.wallets.has(viewer.organisationId)) return refuse("not-found", "No such title.");
  const now = Date.now();
  if (statusOf(title, now) === "retired") return refuse("state", "The title has been surrendered.");
  if (!title.surrenderRequest?.approvedAt)
    return refuse("state", "The carrier has not approved the surrender yet.");
  if (title.pledged || title.listed)
    return refuse("state", "Only an active title that is neither pledged nor listed can be surrendered.");

  let tx = title.surrender;
  if (tx && !awaitsWallet(tx) && !isFinal(tx, now))
    return refuse("busy", "The surrender is already on its way to Cardano.");
  // Never signed and past its time, or refused by the node: a fresh one. Its validity is its own.
  if (!tx || isFinal(tx, now)) tx = startSurrender(data, title, now);
  const { wallet } = tx;
  if (!wallet) return refuse("state", "The surrender is not one a wallet signs.");
  return {
    ok: true,
    answer: { transactionId: tx.id, unsignedTx: wallet.unsignedTx, validTo: iso(wallet.validTo) },
  };
}
