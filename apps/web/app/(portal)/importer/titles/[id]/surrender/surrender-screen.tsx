"use client";

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogTrigger,
  Button,
  buttonClass,
  ErrorState,
  LoadingState,
  Notice,
  PrivacyLabel,
} from "@clearshade/ui";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { useEffect, useRef, useState, type ReactNode } from "react";

import { Fact, Hex, Note } from "@/components/facts";
import { PageMasthead, PortalPage } from "@/components/page-masthead";
import { TitleStatusBadges } from "@/components/title-status";
import { TransactionStatus } from "@/components/transaction-status";
import { sendWitness } from "@/lib/api/offers";
import { explainError } from "@/lib/api/problem";
import { requestSurrender, type HeldTitle } from "@/lib/api/surrender";
import { config } from "@/lib/config";
import { formatAda, formatDateTime, timeLeft } from "@/lib/format";
import { useTransaction } from "@/lib/hooks/use-transaction";
import type { SurrenderSummary } from "@/lib/wallet/check-surrender-tx";
import { useWallet } from "@/lib/wallet/provider";
import { prepareSurrender, signChecked, type Prepared, type Signed } from "@/lib/wallet/sign";
import { WalletError, type Connection } from "@/lib/wallet/types";

import { ConnectFirst, linkClass, useNow } from "../../../offer-parts";
import { explainStop, type Problem } from "../../../offers/[id]/pay/pay-screen";
import { heldTitlesKey, useHeldTitles } from "../../titles-screen";

/*
 * Surrender: the importer hands the title back to the carrier to collect the cargo (DESIGN §5.4,
 * issue #47). It takes three parties' steps, in this order:
 *   1. the importer asks. Nothing is signed, and nothing changes on Cardano;
 *   2. the carrier approves, on its own screen;
 *   3. the importer's wallet signs the transaction that burns the title. The carrier's key and the
 *      platform's fee sponsor sign too, and the sponsor pays.
 *
 * Step 3 is checked as a payment is. One press of the button reads the wallet again, has the
 * platform build the Surrender, reads the title from Cardano, and checks the transaction's own
 * bytes: it must burn exactly this title, spend nothing the wallet holds, and leave no title token
 * in any output (lib/wallet/check-surrender-tx.ts). A transaction that fails never reaches the
 * wallet, and one past its validity is never extended: the importer asks for a fresh one.
 */

type Phase =
  | { step: "idle" }
  | { step: "building" }
  | { step: "checking" }
  /** Checked. The wallet is being asked. */
  | { step: "signing"; prepared: Prepared<SurrenderSummary> }
  /** Signed. The witness is on its way to the platform, or could not be delivered yet. */
  | { step: "sending"; prepared: Prepared<SurrenderSummary>; signed: Signed; undelivered?: Problem }
  | { step: "sent"; transactionId: string };

export function SurrenderScreen({ id }: { id: string }) {
  const { connection } = useWallet();
  const titles = useHeldTitles(connection?.keyHash);
  const title = titles.data?.find((candidate) => candidate.id === id);

  return (
    <PortalPage>
      <PageMasthead title="Surrender title">
        <p>
          <Link href="/importer/titles" className={linkClass}>
            <span className="sr-only">Back to</span> My titles
          </Link>
        </p>
        <p>
          Hand the title back to the carrier to collect the cargo. The carrier approves, and your wallet then
          signs the transaction that destroys the title on Cardano.
        </p>
        <PrivacyLabel kind="public-cardano" />
      </PageMasthead>

      {!connection ? (
        <ConnectFirst>
          A surrender is signed by the wallet that holds the title. Connect it first.
        </ConnectFirst>
      ) : title ? (
        <Body title={title} connection={connection} />
      ) : titles.data ? (
        <Panel id="missing-heading" heading="Not held by this wallet">
          <p className="max-w-[60ch] text-muted">
            The connected wallet’s key holds no title with this ID. Check the address, or switch the wallet to
            the account that holds the title.
          </p>
          <p>
            <Link href="/importer/titles" className={linkClass}>
              My titles
            </Link>
          </p>
        </Panel>
      ) : titles.isError ? (
        <Failure error={titles.error} retry={() => void titles.refetch()} />
      ) : (
        <LoadingState label="Loading the title" className="panel" />
      )}
    </PortalPage>
  );
}

function Failure({ error, retry }: { error: unknown; retry: () => void }) {
  const explained = explainError(error);
  return (
    <ErrorState
      title="The title could not be loaded"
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

/** How far the surrender of a title has come, from what the platform says of the title. */
export type SurrenderStage = "retired" | "not-free" | "ask" | "waiting" | "sign";

export function stageOf(
  title: Pick<HeldTitle, "status" | "pledged" | "listed" | "surrenderRequest">,
): SurrenderStage {
  if (title.status === "retired") return "retired";
  // A lender's or a buyer's claim stands: the contract lets only a free title be surrendered.
  if (title.pledged || title.listed) return "not-free";
  if (title.status !== "surrender_requested") return "ask";
  return title.surrenderRequest?.approvedAt ? "sign" : "waiting";
}

function Body({ title, connection }: { title: HeldTitle; connection: Connection }) {
  const queryClient = useQueryClient();
  const { installed, refresh } = useWallet();
  const now = useNow();
  const [phase, setPhase] = useState<Phase>({ step: "idle" });
  const [problem, setProblem] = useState<Problem | null>(null);
  /** One idempotency key for delivering one witness, kept across attempts to deliver it. */
  const witnessKey = useRef<string | null>(null);
  const statusHeading = useRef<HTMLHeadingElement>(null);

  const wallet = installed?.find((candidate) => candidate.id === connection.walletId)?.name ?? "your wallet";
  const name = `Bill ${title.blNumber}`;
  const stage = stageOf(title);

  // The surrender this page sent, or the one the platform remembers for this title.
  const followedId = phase.step === "sent" ? phase.transactionId : title.surrenderTransactionId;
  const followed = useTransaction(followedId, "Surrender");
  const txStatus = followed.data?.status;
  // A transaction the wallet has not signed is only an offer to the wallet: there is nothing to follow.
  const showProgress = phase.step === "sent" || (txStatus !== undefined && txStatus !== "built");
  const confirmed = showProgress && txStatus === "confirmed";
  const underWay =
    showProgress && (txStatus === undefined || txStatus === "signed" || txStatus === "submitted");
  const retired = stage === "retired" || confirmed;

  const sentNow = phase.step === "sent";
  useEffect(() => {
    // After signing, the keyboard and the screen reader go to where the surrender is followed.
    if (sentNow) statusHeading.current?.focus();
  }, [sentNow]);

  const busy = phase.step !== "idle" && phase.step !== "sent";
  // One that expired or failed leaves the title where it was: the wallet may sign a fresh one.
  const maySign = stage === "sign" && !underWay;

  async function deliver(prepared: Prepared<SurrenderSummary>, signed: Signed) {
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

  async function sign() {
    // The button is shown only when the surrender may be signed, and is disabled while busy.
    if (busy || !maySign) return;
    setProblem(null);
    witnessKey.current = null;
    setPhase({ step: "building" });
    let prepared: Prepared<SurrenderSummary>;
    let signed: Signed;
    try {
      // A fresh key per attempt: each attempt asks for the transaction as it stands now.
      prepared = await prepareSurrender(connection, title.id, crypto.randomUUID(), (step) =>
        setPhase({ step }),
      );
      setPhase({ step: "signing", prepared });
      signed = await signChecked(connection, prepared);
    } catch (error) {
      // The wallet answers with another address: this page takes the new one over.
      if (error instanceof WalletError && error.code === "address-changed") void refresh();
      setProblem(explainStop(error, wallet, "title"));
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
      <Panel id="title-heading" heading={name}>
        <div className="-mt-2">
          <TitleStatusBadges title={title} />
        </div>
        <dl className="grid">
          <Fact term="Title ID">
            <Hex>{title.id}</Hex>
          </Fact>
          <Fact term="Vessel and voyage">
            <p className="text-ink">
              {title.vessel.name}, voyage {title.voyage}
            </p>
          </Fact>
          <Fact term="Held since">
            <p className="text-ink">{formatDateTime(title.acquiredAt ?? title.issuedAt)}</p>
          </Fact>
        </dl>
        <p>
          <Link href={`/verify/${title.id}`} className={linkClass}>
            Verify this title on Cardano
          </Link>
        </p>
      </Panel>

      {showProgress && followedId ? (
        <section aria-labelledby="status-heading" className="panel grid content-start gap-4 p-6 sm:p-7">
          <h2
            id="status-heading"
            ref={statusHeading}
            tabIndex={-1}
            className="type-title text-xl outline-none"
          >
            Your surrender
          </h2>
          <TransactionStatus transactionId={followedId} label="Surrender" />
        </section>
      ) : null}

      {retired ? (
        <Panel id="stage-heading" heading="Surrendered">
          <Notice tone="ok" role="status">
            <strong className="font-semibold">The title has been surrendered.</strong> Its token is destroyed
            on Cardano, so it can never be sold or pledged again. The carrier releases the cargo against it.
          </Notice>
        </Panel>
      ) : stage === "not-free" ? (
        <Panel id="stage-heading" heading="Cannot be surrendered now">
          <p className="max-w-[60ch] text-muted">
            {title.listed
              ? "This title is listed for sale. Only a title that is neither pledged nor listed can be surrendered."
              : "This title is pledged. Only a title that is neither pledged nor listed can be surrendered."}
          </p>
        </Panel>
      ) : stage === "ask" ? (
        <Ask
          title={title}
          keyHash={connection.keyHash}
          onAsked={() => void queryClient.invalidateQueries({ queryKey: heldTitlesKey(connection.keyHash) })}
        />
      ) : stage === "waiting" ? (
        <Panel id="stage-heading" heading="Waiting for the carrier">
          <p role="status" className="max-w-[60ch] text-ink">
            You asked the carrier to take this title back
            {title.surrenderRequest ? ` on ${formatDateTime(title.surrenderRequest.requestedAt)}` : ""}. This
            page shows the next step as soon as the carrier approves.
          </p>
          <Note>Nothing has changed on Cardano. Your wallet still holds the title.</Note>
        </Panel>
      ) : maySign ? (
        <Panel id="stage-heading" heading="Sign the surrender">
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
            <>
              <p className="max-w-[60ch] text-ink">
                The carrier approved
                {title.surrenderRequest?.approvedAt
                  ? ` on ${formatDateTime(title.surrenderRequest.approvedAt)}`
                  : ""}
                . Your wallet’s signature is the last step.
              </p>
              <ul className="grid max-w-[60ch] list-disc gap-1.5 pl-5 text-ink">
                <li>{name} is destroyed on Cardano. This cannot be undone.</li>
                <li>ClearShade pays the fee. Nothing leaves your wallet.</li>
              </ul>
              <Note>
                When you press the button, the transaction is built and checked against the title on Cardano.
                What it does then shows here before your wallet asks you to approve.
              </Note>
            </>
          )}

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
                disabled={busy}
                onClick={() => void sign()}
                className="h-auto min-h-10 py-2 text-left whitespace-normal"
              >
                {problem?.again === "Ask for a fresh transaction"
                  ? problem.again
                  : "Sign surrender in wallet"}
              </Button>
              <p role="status" className="text-muted">
                {phase.step === "building"
                  ? "Asking ClearShade for the transaction."
                  : phase.step === "checking"
                    ? "Reading the title from Cardano and checking the transaction against it."
                    : phase.step === "signing"
                      ? `The transaction passed the check. Approve it in ${wallet}.`
                      : phase.step === "sending"
                        ? "Sending your signature to ClearShade."
                        : ""}
              </p>
            </div>
          )}
        </Panel>
      ) : null}
    </>
  );
}

/** Step 1: the importer asks the carrier. A dialog first, because the end of it cannot be undone. */
function Ask({ title, keyHash, onAsked }: { title: HeldTitle; keyHash: string; onAsked: () => void }) {
  /** One key for one request, kept across attempts to send it. */
  const requestKey = useRef<string | null>(null);
  const ask = useMutation({
    mutationKey: ["importer", "surrender", title.id, keyHash],
    mutationFn: () => {
      requestKey.current ??= crypto.randomUUID();
      return requestSurrender(title.id, requestKey.current);
    },
    onSuccess: () => {
      requestKey.current = null;
      onAsked();
    },
  });
  const failure = ask.isError ? explainError(ask.error) : null;

  return (
    <Panel id="stage-heading" heading="Ask the carrier to take the title back">
      <p className="max-w-[60ch] text-ink">
        When the cargo has arrived, you surrender the title and the carrier releases the cargo against it. The
        carrier approves first. Then your wallet signs.
      </p>
      <Note>Asking signs nothing and changes nothing on Cardano.</Note>
      {failure ? (
        <Notice tone="refused" role="alert" className="grid justify-items-start gap-1.5">
          <p>
            <strong className="font-semibold">The carrier was not asked.</strong> {failure.message}
          </p>
          {failure.detail ? <p className="text-sm text-muted">{failure.detail}</p> : null}
        </Notice>
      ) : null}
      <div>
        <AlertDialog>
          <AlertDialogTrigger asChild>
            <Button busy={ask.isPending} disabled={ask.isPending || ask.isSuccess}>
              Request surrender
            </Button>
          </AlertDialogTrigger>
          <AlertDialogContent
            title="Ask the carrier to take this title back?"
            description={
              <>
                The carrier of bill {title.blNumber} is asked to approve. Once it has, your wallet signs the
                transaction that destroys the title: it can then never be sold or pledged again.
              </>
            }
          >
            <AlertDialogCancel className={buttonClass("secondary", "md")}>Cancel</AlertDialogCancel>
            <AlertDialogAction className={buttonClass("primary", "md")} onClick={() => ask.mutate()}>
              Request surrender
            </AlertDialogAction>
          </AlertDialogContent>
        </AlertDialog>
      </div>
    </Panel>
  );
}

/** After the check: what the transaction itself does, read from its own bytes. */
function Checked({
  summary,
  source,
  name,
  now,
}: {
  summary: SurrenderSummary;
  source: Prepared<SurrenderSummary>["source"];
  name: string;
  now: number;
}) {
  const left = timeLeft(summary.validUntil - now);
  return (
    <section aria-labelledby="checked-heading" className="grid gap-1">
      <h3 id="checked-heading" className="font-semibold text-ink">
        Checked against {source === "cardano" ? "the title on Cardano" : "the stand-in’s record, not Cardano"}
      </h3>
      <dl className="grid">
        <Fact term="Destroys">
          <p className="text-ink">{name}</p>
          <Note>Exactly this title’s token, and no other. This cannot be undone.</Note>
        </Fact>
        <Fact term="Signed with you by">
          <p className="text-ink">The carrier</p>
          <Hex>{summary.carrier}</Hex>
        </Fact>
        <Fact term="Fee">
          <p className="type-figures text-ink">{formatAda(String(summary.fee))}</p>
          <Note>Paid by ClearShade’s fee sponsor, not by you.</Note>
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
      <Note>
        The transaction spends nothing your wallet says it holds, and no output of it holds a title token.
      </Note>
    </section>
  );
}
