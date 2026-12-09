"use client";

import {
  Badge,
  Button,
  buttonClass,
  ErrorState,
  Field,
  LoadingState,
  Notice,
  PrivacyLabel,
  Textarea,
} from "@clearshade/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { useEffect, useMemo, useState, type FormEvent } from "react";

import { CopyButton } from "@/components/copy-button";
import { Hex } from "@/components/facts";
import { PageMasthead, PortalPage } from "@/components/page-masthead";
import { TransactionStatus } from "@/components/transaction-status";
import {
  checkRegistryUpdateTx,
  explainRegistryTxRefusal,
  RegistryTxError,
  type RegistryTxRefusal,
  type RegistryUpdateSummary,
} from "@/lib/admin/check-registry-update-tx";
import { ADMIN_REGISTRY_KEY, type AdminRegistry } from "@/lib/admin/registry";
import { diffRegistry, warningsOf } from "@/lib/admin/registry-draft";
import { explainWitnessRefusal, readWitness, WitnessError } from "@/lib/admin/witness";
import type { MemberName } from "@/lib/api/admin";
import { sendWitness } from "@/lib/api/offers";
import { ApiError, explainError } from "@/lib/api/problem";
import { getRegistryUpdate, practiceWitness, type RegistryUpdate } from "@/lib/api/registry-updates";
import { FINAL_TX_STATUSES } from "@/lib/api/transactions";
import { formatAda, formatDateTime } from "@/lib/format";
import { TX_POLL_MS } from "@/lib/hooks/use-transaction";

import {
  MEMBER_NAMES_KEY,
  nameOf,
  RegistryUnavailable,
  StandInNotice,
  useAdminRegistry,
  useMemberNames,
} from "../../../admin-parts";
import {
  DemoGovernanceNote,
  DiffView,
  REGISTRY_UPDATES_KEY,
  registryUpdateKey,
  UpdateStatusBadge,
  Warnings,
} from "../../registry-parts";

/*
 * One prepared change to the registry: what it does, who has signed, and how far it is
 * (DESIGN §5.2, issue #57).
 *
 * While it waits for signatures, the page reads the transaction's own bytes and holds them
 * against the registry on Cardano (`checkRegistryUpdateTx`). What it shows as the change is the
 * difference between that registry and the datum in those bytes, not the platform's description.
 * A transaction that fails the check gets no signature box.
 *
 * Signatures are collected as witnesses: a verification key and a signature, both public. The
 * admin signs where the key is kept and pastes the witness here. This page has no field for a
 * private key or a seed phrase, and never asks for one.
 */

export function UpdateScreen({ id }: { id: string }) {
  const update = useQuery({
    queryKey: registryUpdateKey(id),
    queryFn: ({ signal }) => getRegistryUpdate(id, signal),
    refetchInterval: (query) =>
      query.state.data && FINAL_TX_STATUSES.includes(query.state.data.status) ? false : TX_POLL_MS,
  });

  return (
    <PortalPage>
      <PageMasthead title="Registry change">
        <p>One change to the registry, from prepared to confirmed on Cardano.</p>
        <PrivacyLabel kind="public-cardano" />
      </PageMasthead>
      <p>
        <Link href="/admin/registry" className="underline underline-offset-4">
          Back to the registry
        </Link>
      </p>
      {update.data ? (
        <Prepared update={update.data} />
      ) : update.isError ? (
        <LoadFailed error={update.error} onRetry={() => void update.refetch()} />
      ) : (
        <LoadingState label="Loading the registry change" className="panel" />
      )}
    </PortalPage>
  );
}

function LoadFailed({ error, onRetry }: { error: unknown; onRetry: () => void }) {
  if (error instanceof ApiError && error.status === 404)
    return (
      <ErrorState
        title="No such registry change"
        message="It may have been prepared on another deployment. The registry page lists the changes that exist."
      />
    );
  const explained = explainError(error);
  return (
    <ErrorState
      title="The registry change could not be loaded"
      message={explained.message}
      requestId={explained.requestId}
      {...(explained.retry === "safe" ? { onRetry } : {})}
    />
  );
}

function Prepared({ update }: { update: RegistryUpdate }) {
  const queryClient = useQueryClient();
  const confirmed = update.status === "confirmed";
  // Confirmed: Cardano has another registry now, and everything read from the old one is stale.
  useEffect(() => {
    if (!confirmed) return;
    void queryClient.invalidateQueries({ queryKey: ADMIN_REGISTRY_KEY });
    void queryClient.invalidateQueries({ queryKey: MEMBER_NAMES_KEY });
  }, [confirmed, queryClient]);

  return (
    <>
      <section aria-labelledby="update-summary" className="panel grid gap-3 p-6 sm:p-8">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          <h2 id="update-summary" className="type-title text-2xl">
            Prepared {formatDateTime(update.createdAt)}
          </h2>
          <UpdateStatusBadge status={update.status} />
        </div>
        <p className="text-muted">
          {update.createdBy ? <>By {update.createdBy}. </> : null}
          {update.status === "built" ? <>Valid until {formatDateTime(update.validTo)}.</> : null}
        </p>
        <DemoGovernanceNote />
      </section>

      {update.status === "built" ? (
        <Waiting update={update} />
      ) : update.status === "expired" ? (
        <Notice className="grid justify-items-start gap-3 p-5">
          <p>
            <strong className="font-semibold">This change expired.</strong> Its validity ended{" "}
            {formatDateTime(update.validTo)} with {update.signatures.length} of {update.signers.length}{" "}
            signatures, so it was never sent to Cardano. The registry is unchanged.
          </p>
          <Link href="/admin/registry/updates/new" className={buttonClass("secondary", "sm")}>
            Prepare it again
          </Link>
        </Notice>
      ) : (
        <section aria-labelledby="update-progress" className="panel grid gap-4 p-6 sm:p-8">
          <h2 id="update-progress" className="type-title text-xl">
            On its way to Cardano
          </h2>
          <TransactionStatus transactionId={update.transactionId} label="Registry update" />
          {confirmed ? (
            <p>
              The registry on Cardano is the new one.{" "}
              <Link href="/admin" className="underline underline-offset-4">
                See the members
              </Link>
            </p>
          ) : null}
        </section>
      )}
    </>
  );
}

type Checked = { ok: true; summary: RegistryUpdateSummary } | { ok: false; code: RegistryTxRefusal };

function check(update: RegistryUpdate, registry: AdminRegistry, now: number): Checked {
  try {
    return {
      ok: true,
      summary: checkRegistryUpdateTx(update.unsignedTx, {
        token: registry.token,
        utxo: registry.utxo,
        current: registry.datum,
        now,
      }),
    };
  } catch (error) {
    if (error instanceof RegistryTxError) return { ok: false, code: error.code };
    throw error;
  }
}

/** A change that still waits for signatures: checked against Cardano before any is asked for. */
function Waiting({ update }: { update: RegistryUpdate }) {
  const registry = useAdminRegistry();
  const names = useMemberNames();
  const data = registry.data;
  // Checked once per answer from the platform or from Cardano, at the time of that answer.
  const checked = useMemo(
    () => (data?.state === "ok" ? check(update, data, Date.now()) : undefined),
    [update, data],
  );

  if (registry.isPending) return <LoadingState label="Reading the registry from Cardano" className="panel" />;
  if (registry.isError || data?.state !== "ok" || !checked)
    return (
      <RegistryUnavailable
        read={data && data.state !== "ok" ? data : undefined}
        error={registry.error}
        onRetry={() => void registry.refetch()}
      />
    );

  if (!checked.ok)
    return (
      <Notice tone="refused" role="alert" className="grid justify-items-start gap-3 p-5">
        <p>
          <strong className="font-semibold">Do not sign this transaction.</strong>{" "}
          {explainRegistryTxRefusal(checked.code)}
        </p>
        <p className="text-sm text-muted">
          This page read the transaction’s own bytes and compared them with the registry on Cardano. No
          signature is collected for a transaction that fails that check.
        </p>
        <Link href="/admin/registry/updates/new" className={buttonClass("secondary", "sm")}>
          Prepare the change again
        </Link>
      </Notice>
    );

  const { summary } = checked;
  const diff = diffRegistry(data.datum, summary.next);
  return (
    <>
      {data.source === "stand-in" ? <StandInNotice /> : null}
      <section aria-labelledby="update-diff" className="panel grid gap-4 p-6 sm:p-8">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          <h2 id="update-diff" className="type-title text-xl">
            What the transaction changes
          </h2>
          <PrivacyLabel kind="public-cardano" />
        </div>
        <p className="max-w-[68ch] text-muted">
          Read from the transaction’s own bytes and compared with the registry on Cardano. This is what a
          signature approves.
        </p>
        <DiffView diff={diff} names={names.data} />
        <Warnings warnings={warningsOf(summary.next, diff)} />
        <p className="text-sm text-muted">
          Fee {formatAda(String(summary.fee))}, paid by the fee sponsor. The transaction spends the registry’s
          output and returns the registry to its address.
          {summary.otherSigners.length > 0
            ? ` It also names ${summary.otherSigners.length} other ${summary.otherSigners.length === 1 ? "key" : "keys"} as signer that ${summary.otherSigners.length === 1 ? "is" : "are"} not an admin of the registry.`
            : ""}
        </p>
      </section>
      <SignaturePanel
        update={update}
        signers={summary.signers}
        admins={data.datum.admins}
        names={names.data}
        practice={data.source === "stand-in"}
      />
    </>
  );
}

/** The problem type the platform answers with when a witness is not from a signer of the transaction. */
const NOT_A_SIGNER = "urn:clearshade:problem:witness-not-a-signer";
/** And when the signature does not verify for this transaction's body. */
const BAD_SIGNATURE = "urn:clearshade:problem:witness-invalid";

function explainRefusedWitness(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.problem.type === NOT_A_SIGNER)
      return "The platform refused this signature: it is not from an admin this transaction names as a signer.";
    if (error.problem.type === BAD_SIGNATURE)
      return "The platform refused this signature: it is not a signature of this transaction by that key. Check that the right transaction was signed.";
  }
  const explained = explainError(error);
  return explained.detail ?? explained.message;
}

/**
 * Collects the admins' signatures for one transaction (issue #57).
 *
 * `signers` are the admins the transaction itself names, read from its bytes: Cardano needs a
 * signature from each of them. `admins` is the registry's whole list, used only to tell an admin
 * that is not named from a key that is no admin at all.
 */
export function SignaturePanel({
  update,
  signers,
  admins,
  names,
  practice,
}: {
  update: RegistryUpdate;
  signers: string[];
  admins: string[];
  names: MemberName[] | undefined;
  /** True only while the stand-in answers: then a made-up signature can be asked for. */
  practice: boolean;
}) {
  const queryClient = useQueryClient();
  const [text, setText] = useState("");
  const [refusal, setRefusal] = useState<string | null>(null);
  const [added, setAdded] = useState<string | null>(null);

  const signedAt = new Map(update.signatures.map((signature) => [signature.keyHash, signature.signedAt]));
  const have = signers.filter((key) => signedAt.has(key)).length;
  const label = (key: string) => nameOf(names, "admin", key) ?? `Admin ${key.slice(0, 8)}…`;

  const send = useMutation({
    mutationFn: ({ witnessSet, key }: { witnessSet: string; key: string; who: string }) =>
      sendWitness(update.transactionId, witnessSet, key),
    onMutate: () => {
      setRefusal(null);
      setAdded(null);
    },
    onSuccess: (_, { who }) => {
      setText("");
      setAdded(`The signature of ${who} was added.`);
      void queryClient.invalidateQueries({ queryKey: REGISTRY_UPDATES_KEY });
      void queryClient.invalidateQueries({ queryKey: ["transaction", update.transactionId] });
    },
    onError: (error) => setRefusal(explainRefusedWitness(error)),
  });

  const fill = useMutation({
    mutationFn: (key: string) => practiceWitness(update.id, key),
    onMutate: () => {
      setRefusal(null);
      setAdded(null);
    },
    onSuccess: (witness) => setText(witness),
    onError: () => setRefusal("The stand-in has no made-up signature for this key."),
  });

  function submit(event: FormEvent) {
    event.preventDefault();
    setAdded(null);
    let read: ReturnType<typeof readWitness>;
    try {
      read = readWitness(text);
    } catch (error) {
      if (!(error instanceof WitnessError)) throw error;
      setRefusal(explainWitnessRefusal(error.code));
      return;
    }
    const keys = read.witnesses.map((witness) => witness.keyHash);
    const stranger = keys.find((key) => !signers.includes(key));
    if (stranger !== undefined) {
      setRefusal(
        admins.includes(stranger)
          ? "This signature is from an admin’s key, but this transaction does not name that admin as a signer. It would not count."
          : "This signature is from a key that is not an admin of the registry.",
      );
      return;
    }
    const again = keys.find((key) => signedAt.has(key));
    if (again !== undefined) {
      setRefusal(`The signature of ${label(again)} has already been collected.`);
      return;
    }
    send.mutate({
      witnessSet: read.witnessSet,
      key: crypto.randomUUID(),
      who: keys.map(label).join(" and "),
    });
  }

  const waiting = signers.filter((key) => !signedAt.has(key));

  return (
    <section aria-labelledby="signatures-heading" className="panel grid gap-5 p-6 sm:p-8">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <h2 id="signatures-heading" className="type-title text-xl">
          Signatures
        </h2>
        <p className="font-medium">
          {have} of {signers.length} admin {signers.length === 1 ? "signature" : "signatures"}
        </p>
      </div>
      <p className="max-w-[68ch] text-muted">
        The transaction names these admins. Cardano accepts it only with a signature from each of them. When
        the last one is in, the platform adds the fee sponsor’s signature and sends it.
      </p>
      <ul aria-label="Signers" className="grid">
        {signers.map((key) => {
          const at = signedAt.get(key);
          return (
            <li
              key={key}
              className="grid gap-2 border-t border-line py-3 first:border-t-0 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-start"
            >
              <span className="grid gap-0.5">
                <span className="font-medium">{label(key)}</span>
                <Hex>{key}</Hex>
              </span>
              {at ? (
                <span className="flex flex-wrap items-center gap-2">
                  <Badge tone="ok">Signed</Badge>
                  <span className="text-sm text-muted">{formatDateTime(at)}</span>
                </span>
              ) : (
                <Badge>Waiting</Badge>
              )}
            </li>
          );
        })}
      </ul>

      <div className="grid gap-2">
        <h3 className="font-medium">The transaction to sign</h3>
        <p className="max-w-[68ch] text-sm text-muted">
          Each admin signs it where the admin key is kept, with a tool that prints a witness and does not send
          the transaction. The key never comes here.
        </p>
        <Textarea
          readOnly
          value={update.unsignedTx}
          aria-label="Unsigned transaction"
          className="type-figures max-h-40 text-sm"
          rows={4}
        />
        <div className="flex flex-wrap items-center gap-3">
          <CopyButton
            value={update.unsignedTx}
            label="Copy the unsigned transaction"
            copied="Transaction copied"
          />
          <span className="text-sm text-muted">
            Transaction <span className="type-figures text-ink">{update.transactionId}</span>
          </span>
        </div>
      </div>

      <form onSubmit={submit} noValidate aria-label="Add a signature" className="grid gap-3">
        <p id="witness-help" className="max-w-[68ch] text-sm text-muted">
          Paste the verification key and signature the signing tool printed, in hexadecimal or as its JSON
          file. A witness holds no private key.{" "}
          <strong className="font-semibold text-ink">Never paste a private key or a seed phrase here.</strong>
        </p>
        <Field id="witness" label="Witness" error={refusal ?? undefined}>
          <Textarea
            id="witness"
            value={text}
            onChange={(event) => {
              setText(event.target.value);
              setRefusal(null);
            }}
            className="type-figures text-sm"
            rows={4}
            spellCheck={false}
            autoComplete="off"
            aria-invalid={refusal ? true : undefined}
            aria-describedby={refusal ? "witness-help witness-error" : "witness-help"}
          />
        </Field>
        <div>
          <Button type="submit" busy={send.isPending}>
            Add signature
          </Button>
        </div>
        <p role="status" className="text-ok empty:hidden">
          {added}
        </p>
      </form>

      {practice && waiting.length > 0 ? (
        <Notice className="grid justify-items-start gap-3">
          <p>
            <strong className="font-semibold">Practice mode.</strong> The stand-in’s admin keys are made up,
            so nothing can sign for them. To try this screen, it can give a made-up signature: 64 bytes that
            would verify against nothing on a real platform.
          </p>
          <ul className="flex flex-wrap gap-3">
            {waiting.map((key) => (
              <li key={key}>
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  busy={fill.isPending && fill.variables === key}
                  onClick={() => fill.mutate(key)}
                >
                  Fill in a made-up signature for {label(key)}
                </Button>
              </li>
            ))}
          </ul>
        </Notice>
      ) : null}
    </section>
  );
}
