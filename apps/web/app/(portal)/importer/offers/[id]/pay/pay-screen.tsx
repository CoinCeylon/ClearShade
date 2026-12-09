"use client";

import { Button, ErrorState, LoadingState, Notice, PrivacyLabel } from "@clearshade/ui";
import { useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { useEffect, useRef, useState, type ReactNode } from "react";

import { Fact, Hex, Note } from "@/components/facts";
import { PageMasthead, PortalPage } from "@/components/page-masthead";
import { TransactionStatus } from "@/components/transaction-status";
import { sendWitness, type Offer } from "@/lib/api/offers";
import { ApiError, explainError } from "@/lib/api/problem";
import { ChainError } from "@/lib/chain/koios";
import { config } from "@/lib/config";
import { formatAda, formatDateTime, formatTusd, timeLeft } from "@/lib/format";
import { useTransaction } from "@/lib/hooks/use-transaction";
import { useWalletBalance } from "@/lib/wallet/balance";
import { TxCheckError, type BuySummary } from "@/lib/wallet/check-buy-tx";
import { explainTxRefusal, explainWalletError } from "@/lib/wallet/messages";
import { useWallet } from "@/lib/wallet/provider";
import { ChainTitleError, prepareBuy, signChecked, type Prepared, type Signed } from "@/lib/wallet/sign";
import { WalletError, type Connection } from "@/lib/wallet/types";

import {
  ConnectFirst,
  isOpen,
  LENDER,
  linkClass,
  OfferBadge,
  OfferFacts,
  offerName,
  OFFERS_KEY,
  splitOf,
  useNow,
  useOffer,
} from "../../../offer-parts";

/*
 * Mode B: the importer pays in tUSD-D and receives the title in one transaction (DESIGN §7.2,
 * issue #47).
 *
 * The importer does not trust the platform to pay only what was agreed (§3.2). So one press of
 * "Sign in wallet" does this, in this order, and stops at the first step that fails:
 *   1. reads the wallet again, and has the platform build the Buy for the address it has now;
 *   2. reads the listing from Cardano, and checks the transaction against it
 *      (lib/wallet/check-buy-tx.ts). A transaction that fails never reaches the wallet;
 *   3. shows what the checked transaction pays, reads the wallet once more, and asks it to sign;
 *   4. sends the wallet's witness to the platform, and follows the transaction.
 * Nothing here changes the transaction, and a transaction past its validity is never extended:
 * the importer asks for a fresh one.
 */

export type Problem = {
  title: string;
  message: string;
  detail?: string | undefined;
  /** What the button that starts again says, when starting again can help. */
  again?: "Try again" | "Ask for a fresh transaction";
};

type Phase =
  | { step: "idle" }
  | { step: "building" }
  | { step: "checking" }
  /** Checked. The wallet is being asked. */
  | { step: "signing"; prepared: Prepared<BuySummary> }
  /** Signed. The witness is on its way to the platform, or could not be delivered yet. */
  | { step: "sending"; prepared: Prepared<BuySummary>; signed: Signed; undelivered?: Problem }
  | { step: "sent"; transactionId: string };

const NOTHING_SIGNED = "Nothing was signed.";

/**
 * Turns whatever stopped a signing before the wallet signed into words. `subject` is what the
 * transaction is checked against on Cardano: the offer for a payment, the title for a surrender.
 */
export function explainStop(error: unknown, wallet: string, subject: "offer" | "title" = "offer"): Problem {
  const record = subject === "offer" ? "listing" : "title";
  if (error instanceof TxCheckError)
    return {
      title: "The transaction was not handed to your wallet",
      message: `It does not match the ${subject} on Cardano. ${explainTxRefusal(error.code, subject === "title" ? "surrender" : "buy")} ${NOTHING_SIGNED}`,
      again: "Ask for a fresh transaction",
    };
  if (error instanceof ChainTitleError) {
    const message = {
      "not-deployed": `The title contract is not deployed on Cardano Preprod yet, so there is no ${record} to check the transaction against.`,
      "not-found": "Cardano holds no such title: it was never issued, or it has been surrendered.",
      rejected:
        subject === "offer"
          ? "The title is not held on Cardano in the way a title is held, so its listing is not believed."
          : "The title is not held on Cardano in the way a title is held, so what Cardano says of it is not believed.",
    }[error.state];
    return {
      title: `The ${subject} could not be read from Cardano`,
      message: `${message} ${NOTHING_SIGNED}`,
    };
  }
  if (error instanceof ChainError)
    return {
      title: "Cardano could not be read",
      message: `Without the ${record} on Cardano the transaction cannot be checked. ${NOTHING_SIGNED}`,
      again: "Try again",
    };
  if (error instanceof WalletError) {
    const problem = explainWalletError(error.code, wallet);
    return {
      title: problem.title,
      // Two of the wallet's messages say it themselves.
      message: /nothing was signed/i.test(problem.message)
        ? problem.message
        : `${problem.message} ${NOTHING_SIGNED}`,
      // After a switch of address the offer may not be this wallet's any more: the page says which.
      ...(error.code === "address-changed" ? {} : { again: "Try again" as const }),
    };
  }
  const explained = explainError(error);
  return {
    title: "The transaction could not be built",
    message: explained.message,
    detail: explained.detail,
    ...(explained.retry === "never" ? {} : { again: "Try again" as const }),
  };
}

export function PayScreen({ id }: { id: string }) {
  const { connection } = useWallet();
  const offer = useOffer(id, connection !== undefined);
  const now = useNow();

  return (
    <PortalPage>
      <PageMasthead title="Pay and receive title">
        <p>
          <Link href="/importer/offers" className={linkClass}>
            <span className="sr-only">Back to</span> Offers
          </Link>
        </p>
        <p>
          You pay in tUSD-D and receive the title in one transaction. Before your wallet is asked to sign, the
          transaction is checked against the offer on Cardano.
        </p>
        <PrivacyLabel kind="public-cardano" />
      </PageMasthead>

      {!connection ? (
        <ConnectFirst>The payment is signed by your own wallet. Connect Lace or Eternl to pay.</ConnectFirst>
      ) : offer.data ? (
        <Body offer={offer.data} connection={connection} now={now} />
      ) : offer.isError ? (
        offer.error instanceof ApiError && offer.error.status === 404 ? (
          <Panel id="missing-heading" heading="No such offer">
            <p className="text-muted">
              There is no offer with this ID for your organisation. Check the address, or find the offer in
              the list.
            </p>
            <p>
              <Link href="/importer/offers" className={linkClass}>
                Your offers
              </Link>
            </p>
          </Panel>
        ) : (
          <Failure error={offer.error} retry={() => void offer.refetch()} />
        )
      ) : (
        <LoadingState label="Loading the offer" className="panel" />
      )}
    </PortalPage>
  );
}

function Failure({ error, retry }: { error: unknown; retry: () => void }) {
  const explained = explainError(error);
  return (
    <ErrorState
      title="The offer could not be loaded"
      message={explained.message}
      requestId={explained.requestId}
      {...(explained.retry === "safe" ? { onRetry: retry } : {})}
    />
  );
}

function Panel({ id, heading, children }: { id: string; heading: string; children: ReactNode }) {
  return (
    <section
      aria-labelledby={id}
      className="panel grid grid-cols-[minmax(0,1fr)] content-start gap-4 p-6 sm:p-7"
    >
      <h2 id={id} className="type-title text-xl">
        {heading}
      </h2>
      {children}
    </section>
  );
}

/** Why this wallet cannot pay for this offer now, or null when it can. */
export function payBlock(offer: Offer, keyHash: string, now: number): string | null {
  if (offer.settlement !== "atomic_swap")
    return "This sale is settled through your bank, not by a payment on Cardano. There is nothing to sign here.";
  if (offer.status === "sold") return null;
  if (offer.buyer.keyHash !== keyHash)
    return "This offer is addressed to another key than the connected wallet’s. Switch the wallet to the account the seller made the offer to.";
  if (offer.status === "cancelled") return "The seller has withdrawn this offer.";
  if (!isOpen(offer, now))
    return offer.status === "open" || offer.status === "expired"
      ? "This offer has run out. Ask the seller for a new one."
      : "This offer is not open.";
  return null;
}

function Body({ offer, connection, now }: { offer: Offer; connection: Connection; now: number }) {
  const queryClient = useQueryClient();
  const { installed, refresh } = useWallet();
  const balance = useWalletBalance();
  const [phase, setPhase] = useState<Phase>({ step: "idle" });
  const [problem, setProblem] = useState<Problem | null>(null);
  /** One idempotency key for delivering one witness, kept across attempts to deliver it. */
  const witnessKey = useRef<string | null>(null);
  const statusHeading = useRef<HTMLHeadingElement>(null);

  const wallet = installed?.find((candidate) => candidate.id === connection.walletId)?.name ?? "your wallet";
  const name = offerName(offer);
  const split = splitOf(offer);

  // The payment this page sent, or the one the platform remembers for this offer.
  const followedId = phase.step === "sent" ? phase.transactionId : offer.buyTransactionId;
  const followed = useTransaction(followedId, "Pay and receive title");
  const txStatus = followed.data?.status;
  // A transaction the wallet has not signed is only an offer to the wallet: there is nothing to follow.
  const showProgress = phase.step === "sent" || (txStatus !== undefined && txStatus !== "built");
  const confirmed = showProgress && txStatus === "confirmed";
  const underWay =
    showProgress && (txStatus === undefined || txStatus === "signed" || txStatus === "submitted");
  const stopped = showProgress && (txStatus === "expired" || txStatus === "failed");

  useEffect(() => {
    // Confirmed moves the title; expired or failed leaves the offer open. The lists catch up either way.
    if (confirmed || stopped) void queryClient.invalidateQueries({ queryKey: OFFERS_KEY });
  }, [confirmed, stopped, queryClient]);

  const sentNow = phase.step === "sent";
  useEffect(() => {
    // After signing, the keyboard and the screen reader go to where the payment is followed.
    if (sentNow) statusHeading.current?.focus();
  }, [sentNow]);

  const block = payBlock(offer, connection.keyHash, now);
  const busy = phase.step !== "idle" && phase.step !== "sent";
  /** What the wallet holds in tUSD-D, once it has said so. Null while tUSD-D is not deployed: nothing to count. */
  const held = balance.data?.tusd ?? null;
  const short = split !== null && held !== null && BigInt(held) < BigInt(split.price) ? held : null;
  const mayPay = block === null && offer.status !== "sold" && !confirmed && !underWay;

  async function deliver(prepared: Prepared<BuySummary>, signed: Signed) {
    setPhase({ step: "sending", prepared, signed });
    witnessKey.current ??= crypto.randomUUID();
    try {
      await sendWitness(signed.transactionId, signed.witnessSet, witnessKey.current);
      witnessKey.current = null;
      setPhase({ step: "sent", transactionId: signed.transactionId });
    } catch (error) {
      const explained = explainError(error);
      const undelivered: Problem = {
        title: "Your signature did not reach ClearShade",
        message: explained.message,
        detail: explained.detail,
        // The same signature is sent again: the wallet is not asked twice for one transaction.
        ...(explained.retry === "never" ? {} : { again: "Try again" as const }),
      };
      setPhase({ step: "sending", prepared, signed, undelivered });
    }
  }

  async function pay() {
    // The button is shown only when the offer may be paid, and is disabled while busy or short of
    // tUSD-D. This line only repeats that.
    if (busy || !mayPay) return;
    setProblem(null);
    witnessKey.current = null;
    setPhase({ step: "building" });
    let prepared: Prepared<BuySummary>;
    let signed: Signed;
    try {
      // A fresh key per attempt: each attempt asks for a transaction of its own.
      prepared = await prepareBuy(connection, offer, crypto.randomUUID(), (step) => setPhase({ step }));
      setPhase({ step: "signing", prepared });
      signed = await signChecked(connection, prepared);
    } catch (error) {
      // The wallet answers with another address: this page takes the new one over.
      if (error instanceof WalletError && error.code === "address-changed") void refresh();
      setProblem(explainStop(error, wallet));
      setPhase({ step: "idle" });
      return;
    }
    await deliver(prepared, signed);
  }

  function startAgain() {
    setProblem(null);
    witnessKey.current = null;
    setPhase({ step: "idle" });
  }

  const prepared = phase.step === "signing" || phase.step === "sending" ? phase.prepared : undefined;
  const undelivered = phase.step === "sending" ? phase.undelivered : undefined;

  return (
    <>
      <Panel id="offer-heading" heading={name}>
        <div className="-mt-2">
          <OfferBadge offer={offer} now={now} />
        </div>
        <dl className="grid">
          <OfferFacts offer={offer} now={now} />
        </dl>
      </Panel>

      {showProgress && followedId ? (
        <section aria-labelledby="status-heading" className="panel grid content-start gap-4 p-6 sm:p-7">
          <h2
            id="status-heading"
            ref={statusHeading}
            tabIndex={-1}
            className="type-title text-xl outline-none"
          >
            Your payment
          </h2>
          <TransactionStatus transactionId={followedId} label="Pay and receive title" />
          {confirmed ? (
            <Notice tone="ok" role="status" className="grid justify-items-start gap-2">
              <p>
                <strong className="font-semibold">The title is yours.</strong> Cardano now names your wallet’s
                key as its holder.
              </p>
              <p className="flex flex-wrap gap-x-5 gap-y-2">
                <Link href="/importer/titles" className={linkClass}>
                  My titles
                </Link>
                <Link href={`/verify/${offer.titleId}`} className={linkClass}>
                  Verify this title on Cardano
                </Link>
              </p>
            </Notice>
          ) : null}
          {stopped && phase.step === "sent" ? (
            <p>
              <Button variant="secondary" onClick={startAgain}>
                Ask for a fresh transaction
              </Button>
            </p>
          ) : null}
        </section>
      ) : null}

      {block !== null ? (
        <Panel id="pay-heading" heading="Nothing to sign">
          <p className="max-w-[60ch] text-muted">{block}</p>
          <p>
            <Link href="/importer/offers" className={linkClass}>
              Your offers
            </Link>
          </p>
        </Panel>
      ) : mayPay && phase.step !== "sent" ? (
        <Panel id="pay-heading" heading="What you sign">
          {config.standIn ? (
            <Notice>
              <strong className="font-semibold">Practice mode.</strong> No platform API is connected, so the
              transaction is compared with the stand-in’s record of the title, not with Cardano, and nothing
              is sent to a chain.
            </Notice>
          ) : null}

          {prepared ? (
            <Checked summary={prepared.checked.summary} source={prepared.source} name={name} now={now} />
          ) : (
            <Expected offer={offer} name={name} />
          )}

          {held !== null && short === null && !prepared ? (
            <p className="text-muted">
              This wallet holds <span className="type-figures text-ink">{formatTusd(held)}</span>.
            </p>
          ) : null}

          {short !== null && !prepared ? (
            <Notice tone="refused" role="alert" className="grid justify-items-start gap-2">
              <p>
                <strong className="font-semibold">This wallet does not hold enough tUSD-D.</strong> It holds{" "}
                {formatTusd(short)}; the price is {formatTusd(split!.price)}.
              </p>
              <p>
                <Link href="/importer" className={linkClass}>
                  Get test tUSD-D on the Wallet page
                </Link>
              </p>
            </Notice>
          ) : null}

          {problem ? (
            <Notice tone="refused" role="alert" className="grid justify-items-start gap-1.5">
              <p>
                <strong className="font-semibold">{problem.title}.</strong> {problem.message}
              </p>
              {problem.detail ? <p className="text-sm text-muted">{problem.detail}</p> : null}
            </Notice>
          ) : null}

          {undelivered && phase.step === "sending" ? (
            <Notice tone="refused" role="alert" className="grid justify-items-start gap-2">
              <p>
                <strong className="font-semibold">{undelivered.title}.</strong> {undelivered.message}
              </p>
              {undelivered.detail ? <p className="text-sm text-muted">{undelivered.detail}</p> : null}
              <p className="flex flex-wrap gap-3">
                {undelivered.again ? (
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => void deliver(phase.prepared, phase.signed)}
                  >
                    Send the signature again
                  </Button>
                ) : null}
                <Button variant="secondary" size="sm" onClick={startAgain}>
                  Ask for a fresh transaction
                </Button>
              </p>
            </Notice>
          ) : (
            <div className="grid justify-items-start gap-2">
              <Button
                busy={busy}
                disabled={busy || short !== null}
                onClick={() => void pay()}
                className="h-auto min-h-10 py-2 text-left whitespace-normal"
              >
                {problem?.again === "Ask for a fresh transaction" ? problem.again : "Sign in wallet"}
              </Button>
              <p role="status" className="text-muted">
                {phase.step === "building"
                  ? "Building the transaction for your wallet’s address."
                  : phase.step === "checking"
                    ? "Reading the offer from Cardano and checking the transaction against it."
                    : phase.step === "signing"
                      ? `The transaction passed the check. Approve it in ${wallet}: the figures there should match the ones above.`
                      : phase.step === "sending"
                        ? "Sending your signature to ClearShade."
                        : ""}
              </p>
            </div>
          )}
        </Panel>
      ) : offer.status === "sold" && !showProgress ? (
        <Panel id="pay-heading" heading="Already paid">
          <p className="max-w-[60ch] text-muted">
            This offer has been paid for, and the title has moved to the buyer’s key. There is nothing more to
            sign.
          </p>
          <p>
            <Link href="/importer/titles" className={linkClass}>
              My titles
            </Link>
          </p>
        </Panel>
      ) : null}
    </>
  );
}

/** Before the transaction exists: what the offer says it will pay. */
function Expected({ offer, name }: { offer: Offer; name: string }) {
  const split = splitOf(offer);
  return (
    <>
      <ul className="grid max-w-[60ch] list-disc gap-1.5 pl-5 text-ink">
        {split && split.lender !== "0" ? (
          <li>
            <span className="type-figures">{formatTusd(split.lender)}</span> to {LENDER}
          </li>
        ) : null}
        {split && split.seller !== "0" ? (
          <li>
            <span className="type-figures">{formatTusd(split.seller)}</span> to the seller
          </li>
        ) : null}
        <li>{name} to you</li>
      </ul>
      <Note>
        These are the platform’s figures. When you press the button, the transaction is built and checked
        against the offer on Cardano; the checked figures, with the fee, then show here before your wallet
        asks you to approve.
      </Note>
    </>
  );
}

/** After the check: what the transaction itself pays, read from its own bytes. */
function Checked({
  summary,
  source,
  name,
  now,
}: {
  summary: BuySummary;
  source: Prepared<BuySummary>["source"];
  name: string;
  now: number;
}) {
  const left = timeLeft(summary.validUntil - now);
  return (
    <section aria-labelledby="checked-heading" className="grid gap-1">
      <h3 id="checked-heading" className="font-semibold text-ink">
        Checked against {source === "cardano" ? "the offer on Cardano" : "the stand-in’s record, not Cardano"}
      </h3>
      <dl className="grid">
        {summary.lenderAmount > 0n ? (
          <Fact term={`To ${LENDER}`}>
            <p className="type-figures text-ink">{formatTusd(String(summary.lenderAmount))}</p>
            {summary.lender ? <Hex>{summary.lender}</Hex> : null}
          </Fact>
        ) : null}
        {summary.sellerAmount > 0n ? (
          <Fact term="To the seller">
            <p className="type-figures text-ink">{formatTusd(String(summary.sellerAmount))}</p>
            <Hex>{summary.seller}</Hex>
          </Fact>
        ) : null}
        <Fact term="To you">
          <p className="text-ink">{name}</p>
          <Note>The title stays in the title contract, with your wallet’s key as its holder.</Note>
        </Fact>
        <Fact term="Fee">
          <p className="type-figures text-ink">{formatAda(String(summary.fee))}</p>
          <Note>
            {formatAda(String(summary.adaWithPayments + summary.adaWithTitle))} more travels with the payments
            and the title, as Cardano requires of every output. Up to{" "}
            {formatAda(String(summary.totalCollateral))} of collateral is taken only if the transaction fails
            on Cardano.
          </Note>
        </Fact>
        <Fact term="Valid until">
          <p className="text-ink">{formatDateTime(new Date(summary.validUntil).toISOString())}</p>
          <Note>
            {left
              ? `${left} left. After that it can no longer be sent, and you ask for a fresh one.`
              : "This transaction can no longer be sent. Ask for a fresh one."}
          </Note>
        </Fact>
      </dl>
      <Note>Every other output of the transaction returns to your own wallet. Nothing is minted.</Note>
    </section>
  );
}
