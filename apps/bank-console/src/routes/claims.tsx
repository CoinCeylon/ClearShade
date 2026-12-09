import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogTrigger,
  Badge,
  Button,
  Dialog,
  DialogClose,
  DialogContent,
  DialogTrigger,
  EmptyState,
  ErrorState,
  Field,
  Input,
  LoadingState,
  Notice,
  PrivacyLabel,
  Table,
  Td,
  Th,
  buttonClass,
} from "@clearshade/ui";
import { useId, useRef, useState, type FormEvent } from "react";
import { Link } from "react-router";

import { useClaims, useReleaseClaim, useRenewClaim, type Claim } from "../api/loans";
import { explainError } from "../api/problem";
import { ExplorerLink } from "../financing/explorer-link";
import { useIdempotencyKey } from "../financing/idempotency";
import { CLAIM_STATE_WORDS } from "../financing/words";
import { useFocusOn } from "../focus";
import { formatDate, shortId } from "../format";
import { usePageTitle } from "../page-title";
import { useConfig } from "../providers";

/*
 * The bank's claims in the financing registry on Midnight. A claim is what stops a second bank
 * from lending on the same shipment, so releasing one is guarded twice: the button is off while
 * the bank's one-time key still holds a pledge on Cardano, and the node refuses as well.
 */

const DAY_MS = 86_400_000;
/** The calendar day of a moment, in UTC, as a date field writes it. */
const day = (time: number) => new Date(time).toISOString().slice(0, 10);

/**
 * The days a claim can be renewed to: after its present expiry, up to its lifetime cap. Null when
 * there is no such day, which is a claim already at its one-year limit.
 */
export function renewalRange(claim: Pick<Claim, "expiresAt" | "lifetimeCapAt">) {
  const first = day(Date.parse(claim.expiresAt) + DAY_MS);
  const last = day(Date.parse(claim.lifetimeCapAt));
  return first <= last ? { first, last } : null;
}

/** Reads the chosen day. Returns the moment to send, or the message to show. */
export function readRenewal(
  value: string,
  claim: Pick<Claim, "expiresAt" | "lifetimeCapAt">,
): { expiresAt: string } | { error: string } {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || Number.isNaN(Date.parse(`${value}T00:00:00.000Z`)))
    return { error: "Enter the new expiry date" };
  const range = renewalRange(claim);
  if (!range) return { error: "This claim is at its one-year limit and cannot be renewed" };
  if (value < range.first)
    return { error: `Choose a date after the present expiry, ${formatDate(claim.expiresAt)}` };
  if (value > range.last)
    return { error: `Choose ${formatDate(claim.lifetimeCapAt)} or earlier: a claim lives one year at most` };
  return { expiresAt: `${value}T00:00:00.000Z` };
}

type Outcome =
  | { kind: "renewed"; who: string; txHash: string; expiresAt: string }
  | { kind: "released"; who: string; txHash: string };

const whose = (claim: Claim) =>
  claim.exporter ?? (claim.titleId ? `title ${shortId(claim.titleId)}` : "this shipment");

/** Live claims first, the one that ends soonest at the top: that is the one an officer must act on. */
const sorted = (items: Claim[]) =>
  [...items].sort(
    (a, b) =>
      Number(a.state !== "live") - Number(b.state !== "live") || a.expiresAt.localeCompare(b.expiresAt),
  );

export function Claims() {
  usePageTitle("Claims");
  const { displayName } = useConfig();
  const claims = useClaims();
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const outcomeRef = useFocusOn<HTMLDivElement>(outcome);

  return (
    <>
      <div className="grid gap-2">
        <h1 className="type-title text-3xl">Claims</h1>
        <p className="flex flex-wrap items-center gap-2 text-muted">
          <PrivacyLabel kind="private-bank" />
          Only your bank can tell that these claims are its own. The registry shows others a yes or a no.
        </p>
      </div>

      {outcome ? (
        <div ref={outcomeRef} tabIndex={-1} className="rounded-md outline-none">
          <Notice tone="ok" role="status" className="grid gap-1">
            <p>
              {outcome.kind === "renewed"
                ? `Claim for ${outcome.who} renewed until ${formatDate(outcome.expiresAt)}.`
                : `Claim for ${outcome.who} released. Any member bank can now lend on this shipment.`}
            </p>
            <p className="text-sm">
              <ExplorerLink chain="midnight" hash={outcome.txHash} />
            </p>
          </Notice>
        </div>
      ) : null}

      {claims.isError && !claims.data ? (
        <ErrorState
          title="The claims could not be loaded"
          message={explainError(claims.error).message}
          requestId={explainError(claims.error).requestId}
          onRetry={() => void claims.refetch()}
        />
      ) : !claims.data ? (
        <LoadingState label="Loading the claims" />
      ) : claims.data.items.length === 0 ? (
        <EmptyState title="No claims yet">
          <p>
            {displayName} has no claims in the financing registry. Your node registers one each time a loan is
            approved.
          </p>
        </EmptyState>
      ) : (
        <Table aria-label="Claims">
          <thead>
            <tr>
              <Th>Loan</Th>
              <Th>Claim</Th>
              <Th>Expires</Th>
              <Th>One-year limit</Th>
              <Th>Pledge on Cardano</Th>
              <Th>Last renewal</Th>
              <Th>Actions</Th>
            </tr>
          </thead>
          <tbody>
            {sorted(claims.data.items).map((claim) => (
              <tr key={claim.id}>
                <Td>
                  {claim.loanId ? (
                    <Link
                      to={`/portfolio/${claim.loanId}`}
                      className="rounded-sm font-medium underline underline-offset-4"
                    >
                      {whose(claim)}
                    </Link>
                  ) : (
                    whose(claim)
                  )}
                  <p className="text-sm text-muted">
                    {claim.titleId ? `Title ${shortId(claim.titleId)}` : "No title"}
                  </p>
                </Td>
                <Td>
                  <Badge tone={claim.state === "live" ? "accent" : "neutral"}>
                    {CLAIM_STATE_WORDS[claim.state]}
                  </Badge>
                </Td>
                <Td className="whitespace-nowrap">{formatDate(claim.expiresAt)}</Td>
                <Td className="whitespace-nowrap">{formatDate(claim.lifetimeCapAt)}</Td>
                <Td>{claim.pledgeHeld ? "Still held" : "Not held"}</Td>
                <Td className="whitespace-nowrap">
                  {claim.lastRenewedAt ? formatDate(claim.lastRenewedAt) : "Never"}
                </Td>
                <Td>
                  {claim.state === "live" ? (
                    <Actions claim={claim} onDone={setOutcome} />
                  ) : (
                    <span className="text-muted">Nothing to do</span>
                  )}
                </Td>
              </tr>
            ))}
          </tbody>
        </Table>
      )}
    </>
  );
}

function Actions({ claim, onDone }: { claim: Claim; onDone: (outcome: Outcome) => void }) {
  const id = useId();
  const range = renewalRange(claim);
  return (
    <div className="grid gap-2">
      <div className="flex flex-wrap gap-2">
        {range ? <Renew claim={claim} range={range} onDone={onDone} /> : null}
        <Release claim={claim} reasonId={`${id}-held`} onDone={onDone} />
      </div>
      {range ? null : <p className="text-sm text-muted">At its one-year limit: it cannot be renewed.</p>}
      {claim.pledgeHeld ? (
        <p id={`${id}-held`} className="text-sm text-muted">
          Your pledge on Cardano is still active
        </p>
      ) : null}
    </div>
  );
}

function Renew({
  claim,
  range,
  onDone,
}: {
  claim: Claim;
  range: { first: string; last: string };
  onDone: (outcome: Outcome) => void;
}) {
  const id = useId();
  const renew = useRenewClaim(claim.id);
  const keyFor = useIdempotencyKey();
  const [open, setOpen] = useState(false);
  // Four weeks more, or the one-year limit if that comes first.
  const fourWeeks = day(Date.parse(claim.expiresAt) + 28 * DAY_MS);
  const [value, setValue] = useState(fourWeeks < range.last ? fourWeeks : range.last);
  const [error, setError] = useState<string>();
  /** True once the claim is renewed: focus then goes to the result, not back to the button. */
  const renewed = useRef(false);

  function submit(event: FormEvent) {
    event.preventDefault();
    const read = readRenewal(value, claim);
    if ("error" in read) return setError(read.error);
    setError(undefined);
    renew.mutate(
      { expiresAt: read.expiresAt, idempotencyKey: keyFor(read.expiresAt) },
      {
        onSuccess: (result) => {
          renewed.current = true;
          setOpen(false);
          onDone({ kind: "renewed", who: whose(claim), txHash: result.txHash, expiresAt: result.expiresAt });
        },
      },
    );
  }

  const failure = renew.isError ? explainError(renew.error) : null;

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) renewed.current = false;
        else renew.reset();
      }}
    >
      <DialogTrigger asChild>
        <Button variant="secondary">
          Renew<span className="sr-only"> the claim for {whose(claim)}</span>
        </Button>
      </DialogTrigger>
      <DialogContent
        title="Renew this claim"
        onCloseAutoFocus={(event) => {
          if (renewed.current) event.preventDefault();
        }}
        description={`The claim for ${whose(claim)} expires on ${formatDate(claim.expiresAt)}. It can live until ${formatDate(claim.lifetimeCapAt)} at most, one year after it was registered.`}
      >
        <form noValidate onSubmit={submit} className="grid gap-4">
          <Field
            id={`${id}-date`}
            label="New expiry date"
            error={error}
            hint="Your node rounds it up to a whole week, and never past the one-year limit."
          >
            <Input
              id={`${id}-date`}
              type="date"
              value={value}
              min={range.first}
              max={range.last}
              aria-invalid={error ? true : undefined}
              aria-describedby={`${id}-date-${error ? "error" : "hint"}`}
              onChange={(event) => {
                setValue(event.target.value);
                setError(undefined);
              }}
            />
          </Field>
          {failure ? (
            <Notice tone="refused" role="alert">
              The claim was not renewed. {failure.message}
            </Notice>
          ) : null}
          <div className="flex flex-wrap justify-end gap-3">
            <DialogClose className={buttonClass("secondary")}>Go back</DialogClose>
            <Button type="submit" busy={renew.isPending}>
              {renew.isPending ? "Renewing" : "Renew the claim"}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function Release({
  claim,
  reasonId,
  onDone,
}: {
  claim: Claim;
  reasonId: string;
  onDone: (outcome: Outcome) => void;
}) {
  const release = useReleaseClaim(claim.id);
  const keyFor = useIdempotencyKey();
  const failure = release.isError ? explainError(release.error) : null;

  return (
    <>
      <AlertDialog>
        <AlertDialogTrigger asChild>
          <Button
            variant="secondary"
            // Off while the pledge is live: a live pledge must always have a live claim (DESIGN §6.5).
            disabled={claim.pledgeHeld || release.isPending}
            busy={release.isPending}
            aria-describedby={claim.pledgeHeld ? reasonId : undefined}
          >
            {release.isPending ? "Releasing" : "Release"}
            <span className="sr-only"> the claim for {whose(claim)}</span>
          </Button>
        </AlertDialogTrigger>
        <AlertDialogContent
          title="Release this claim?"
          description={`Your node will release the claim for ${whose(claim)} on Midnight. Any member bank can then lend on this shipment. Release it only when the loan is repaid or written off.`}
        >
          <AlertDialogCancel className={buttonClass("secondary")}>Go back</AlertDialogCancel>
          <AlertDialogAction
            className={buttonClass("primary")}
            onClick={() =>
              release.mutate(
                { idempotencyKey: keyFor(claim.id) },
                {
                  onSuccess: (result) =>
                    onDone({ kind: "released", who: whose(claim), txHash: result.txHash }),
                },
              )
            }
          >
            Release the claim
          </AlertDialogAction>
        </AlertDialogContent>
      </AlertDialog>
      {failure ? (
        <Notice tone="refused" role="alert" className="basis-full">
          The claim was not released. {failure.message}
        </Notice>
      ) : null}
    </>
  );
}
