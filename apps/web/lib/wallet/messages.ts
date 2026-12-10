import type { TxRefusal } from "./check-buy-tx";
import type { WalletErrorCode } from "./types";

/* What the importer reads when the wallet could not be used, and what to do about it. */

export const PREPROD_FAUCET_URL = "https://docs.cardano.org/cardano-testnets/tools/faucet";

export type WalletProblem = {
  title: string;
  message: string;
  /** Whether the same wallet can simply be asked again. */
  retry: boolean;
  /** Whether test ADA from the Preprod faucet is part of the way out. */
  faucet?: true;
};

/** `wallet` is the wallet's name as its extension gives it: "Lace", "Eternl". */
export function explainWalletError(code: WalletErrorCode, wallet: string): WalletProblem {
  switch (code) {
    case "refused":
      return {
        title: "The wallet did not give access",
        message: `The connection request in ${wallet} was declined. Connect again and approve it to continue.`,
        retry: true,
      };
    case "mainnet-refused":
      return {
        title: "This wallet is on mainnet",
        message: `ClearShade is a demonstration on test networks only, so a mainnet wallet is refused. In ${wallet}, switch the network to Preprod, then connect again.`,
        retry: true,
      };
    case "not-on-preprod":
      return {
        title: "Switch your wallet to Preprod and fund it from the Preprod faucet",
        message: `Cardano Preprod knows no transaction this wallet holds funds from. The wallet is on another test network, such as Preview, or it is empty. In ${wallet}, switch the network to Preprod, get test ADA from the faucet, then connect again.`,
        retry: true,
        faucet: true,
      };
    case "network-unconfirmed":
      return {
        title: "The wallet's network could not be checked",
        message:
          "Cardano Preprod could not be asked just now, so the wallet is not connected. Nothing is wrong with the wallet. Try again in a moment.",
        retry: true,
      };
    case "unsupported-address":
      return {
        title: "This wallet's address cannot be used",
        message: `It is not a test-network address that one payment key controls: a script may control it. Use an ordinary ${wallet} account.`,
        retry: false,
      };
    case "address-changed":
      return {
        title: "The wallet switched to another address",
        message:
          "Nothing was signed. This page now shows the wallet's new address. Check it, then try again.",
        retry: true,
      };
    case "sign-refused":
      return {
        title: "The signature was declined",
        message: `The request in ${wallet} was declined, so nothing was signed.`,
        retry: true,
      };
    case "failed":
      return {
        title: "The wallet did not answer",
        message: `Open ${wallet}, unlock it, and try again.`,
        retry: true,
      };
  }
}

/** What a surrender is told where the words for a payment would not fit. */
const SURRENDER_WORDS: Partial<Record<TxRefusal, string>> = {
  "title-not-spent": "The transaction does not spend this title’s output on Cardano.",
  "unexpected-part":
    "The transaction does more than destroy the title: it holds a certificate, a withdrawal, a vote or another part a surrender does not have.",
  validity: "The transaction has no end to its validity.",
};

/**
 * Why a transaction the platform built was not handed to the wallet, in a sentence. `kind` is what
 * the transaction was to be: a few refusals are worded for it.
 */
export function explainTxRefusal(code: TxRefusal, kind: "buy" | "surrender" = "buy"): string {
  const surrender = kind === "surrender" ? SURRENDER_WORDS[code] : undefined;
  if (surrender !== undefined) return surrender;
  switch (code) {
    case "unreadable":
      return "The transaction could not be read in full, so it could not be checked.";
    case "not-for-sale":
      return "On Cardano, this title is not offered for a payment in tUSD-D.";
    case "not-for-you":
      return "On Cardano, this title is offered to another key than this wallet’s.";
    case "listing-expired":
      return "On Cardano, the offer has run out.";
    case "title-not-spent":
      return "The transaction does not spend the title this offer is for.";
    case "mints":
      return "The transaction makes or destroys tokens. A purchase does neither.";
    case "unexpected-part":
      return "The transaction does more than pay and move the title: it holds a certificate, a withdrawal, a vote or another part a purchase does not have.";
    case "wrong-network":
      return "The transaction is for another network than Cardano’s test network.";
    case "validity":
      return "The transaction has no end to its validity, or one after the offer runs out.";
    case "tx-expired":
      return "The transaction’s validity has already ended. Ask for a fresh transaction.";
    case "title-output":
      return "The transaction would not leave the title in the title contract with this wallet’s key as its holder.";
    case "lender-payment":
      return "The payment to the lender (one-time key) is not the amount in the listing on Cardano.";
    case "seller-payment":
      return "The payment to the seller is not the price less the lender’s amount.";
    case "stray-output":
      return "The transaction pays an address that is neither the lender’s, the seller’s nor one of this wallet’s.";
    case "fee-too-high":
      return "The fee is above 5 ADA.";
    case "collateral":
      return "The collateral is not stated, is above 10 ADA, or its change would not come back to this wallet.";
    case "not-yours":
      return "On Cardano, this title is held by another key than this wallet’s.";
    case "not-free":
      return "On Cardano, this title is pledged or listed. Only a free title can be surrendered.";
    case "not-burned":
      return "The transaction does not destroy exactly this title’s token and nothing else.";
    case "spends-wallet":
      return "The transaction spends from this wallet. A surrender is paid for by the platform and takes nothing from you.";
    case "title-kept":
      return "The transaction would leave a title token in one of its outputs. A surrender only destroys this title.";
  }
}
