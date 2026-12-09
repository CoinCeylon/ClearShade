"use client";

import {
  Badge,
  Button,
  buttonClass,
  Checkbox,
  Field,
  Input,
  LoadingState,
  Notice,
  PrivacyLabel,
} from "@clearshade/ui";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, type FormEvent, type ReactNode } from "react";

import { CopyButton } from "@/components/copy-button";
import { Hex } from "@/components/facts";
import { PageMasthead, PortalPage } from "@/components/page-masthead";
import { ADMIN_REGISTRY_KEY, type AdminRegistry } from "@/lib/admin/registry";
import {
  datumFile,
  datumOf,
  diffRegistry,
  draftFrom,
  draftProblems,
  warningsOf,
  type CarrierRow,
  type Draft,
} from "@/lib/admin/registry-draft";
import type { MemberKind, MemberName } from "@/lib/api/admin";
import { ApiError, explainError } from "@/lib/api/problem";
import { buildRegistryUpdate, type RegistryUpdateRequest } from "@/lib/api/registry-updates";

import {
  nameOf,
  RegistryUnavailable,
  StandInNotice,
  useAdminRegistry,
  useMemberNames,
} from "../../../admin-parts";
import {
  DemoGovernanceNote,
  DiffView,
  NamedKey,
  REGISTRY_UPDATES_KEY,
  registryUpdateKey,
  Warnings,
} from "../../registry-parts";

/*
 * The draft of a change to the registry (DESIGN §5.2, issue #57).
 *
 * The draft starts as the registry on Cardano. The admin adds or removes carriers, banks and
 * admins, or changes the threshold; the page checks the result with the validator's rules, and
 * says what the change does. Then the platform builds the transaction, or the admin takes the
 * datum file to `pnpm registry:update`.
 *
 * Nothing on this page signs. No field here takes a private key or a seed phrase.
 */

type List = "carriers" | "banks" | "admins";

export function DraftScreen() {
  const registry = useAdminRegistry();
  const names = useMemberNames();

  return (
    <PortalPage>
      <PageMasthead title="Prepare a registry change">
        <p>
          Start from the registry on Cardano, change it, and see what the change does before anyone signs.
        </p>
        <PrivacyLabel kind="public-cardano" />
      </PageMasthead>
      {registry.isPending ? (
        <LoadingState label="Reading the registry from Cardano" className="panel" />
      ) : registry.isError || registry.data.state !== "ok" ? (
        <RegistryUnavailable
          read={registry.data && registry.data.state !== "ok" ? registry.data : undefined}
          error={registry.error}
          onRetry={() => void registry.refetch()}
        />
      ) : (
        // A draft is a change to one registry output. When Cardano has another, it starts again.
        <DraftEditor
          key={`${registry.data.utxo.txHash}#${registry.data.utxo.index}`}
          registry={registry.data}
          names={names.data}
        />
      )}
    </PortalPage>
  );
}

const SINGULAR: Record<List, MemberKind> = { carriers: "carrier", banks: "bank", admins: "admin" };

export function DraftEditor({
  registry,
  names,
}: {
  registry: AdminRegistry;
  names: MemberName[] | undefined;
}) {
  const { datum, utxo, source } = registry;
  const router = useRouter();
  const queryClient = useQueryClient();
  const [draft, setDraft] = useState<Draft>(() => draftFrom(datum));
  // Cardano needs a signature from every admin a transaction names, so the fewest are named first.
  const [signers, setSigners] = useState<string[]>(() => datum.admins.slice(0, datum.threshold));
  const [attempted, setAttempted] = useState(false);

  const problems = draftProblems(draft);
  const valid = Object.keys(problems).length === 0;
  const next = valid ? datumOf(draft, datum.version) : null;
  const diff = next ? diffRegistry(datum, next) : null;

  const blockers: string[] = [];
  if (!valid) blockers.push("Some of the draft is not valid. Each field is marked.");
  else if (diff?.empty) blockers.push("The draft changes nothing yet.");
  if (signers.length < datum.threshold)
    blockers.push(
      `The registry needs ${datum.threshold} admin ${datum.threshold === 1 ? "signature" : "signatures"}. Choose at least that many admins to sign.`,
    );

  const build = useMutation({
    mutationFn: ({ request, key }: { request: RegistryUpdateRequest; key: string }) =>
      buildRegistryUpdate(request, key),
    onSuccess: (update) => {
      queryClient.setQueryData(registryUpdateKey(update.id), update);
      void queryClient.invalidateQueries({ queryKey: REGISTRY_UPDATES_KEY, exact: true });
      router.push(`/admin/registry/updates/${encodeURIComponent(update.id)}`);
    },
  });

  function submit(event: FormEvent) {
    event.preventDefault();
    setAttempted(true);
    if (blockers.length > 0 || !next) return;
    build.mutate({
      request: { datum: datumFile(next), basedOn: utxo, signers },
      key: crypto.randomUUID(),
    });
  }

  const patch = (list: List, index: number, change: Partial<CarrierRow>) =>
    setDraft((current) => ({
      ...current,
      [list]: current[list].map((row, at) => (at === index ? { ...row, ...change } : row)),
    }));
  const discard = (list: List, index: number) =>
    setDraft((current) => ({ ...current, [list]: current[list].filter((_, at) => at !== index) }));
  const add = (list: List) =>
    setDraft((current) => ({
      ...current,
      [list]: [
        ...current[list],
        { key: "", existing: false, removed: false, ...(list === "carriers" ? { code: "" } : {}) },
      ],
    }));

  /** A problem is shown once the field holds something, or once the admin has tried to build. */
  const shown = (field: string, value: string) =>
    attempted || value.trim() !== "" ? problems[field] : undefined;

  /** A new row's number among the new rows of its list, for its labels. */
  const newNumber = (list: List, index: number) =>
    draft[list].slice(0, index + 1).filter((row) => !row.existing).length;

  function keyRows(list: "banks" | "admins") {
    const kind = SINGULAR[list];
    return draft[list].map((row, index) => {
      if (row.existing)
        return (
          <ExistingRow
            key={row.key}
            removed={row.removed}
            what={`${kind} ${nameOf(names, kind, row.key) ?? `${row.key.slice(0, 8)}…`}`}
            onToggle={() => patch(list, index, { removed: !row.removed })}
          >
            <NamedKey names={names} kind={kind} value={row.key} />
          </ExistingRow>
        );
      const number = newNumber(list, index);
      const id = `${kind}-key-${index}`;
      const error = shown(`${list}.${index}`, row.key);
      return (
        <li key={`new-${index}`} className="grid gap-3 border-t border-line py-4 first:border-t-0">
          <Field id={id} label={`Key hash of new ${kind} ${number}`} error={error}>
            <Input
              id={id}
              value={row.key}
              onChange={(event) => patch(list, index, { key: event.target.value })}
              className="type-figures"
              spellCheck={false}
              autoComplete="off"
              maxLength={80}
              aria-invalid={error ? true : undefined}
              aria-describedby={error ? `${id}-error` : undefined}
            />
          </Field>
          <div>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={() => discard(list, index)}
              aria-label={`Discard new ${kind} ${number}`}
            >
              Discard
            </Button>
          </div>
        </li>
      );
    });
  }

  const thresholdId = "registry-threshold";
  const admins = draft.admins.filter((row) => !row.removed).length;

  return (
    <form onSubmit={submit} noValidate aria-label="Registry change" className="grid gap-6">
      {source === "stand-in" ? <StandInNotice /> : null}

      <fieldset className="panel grid gap-2 p-6 sm:p-8">
        <legend className="type-title float-left mb-2 w-full text-xl">Carriers</legend>
        <p className="max-w-[64ch] text-muted">
          A carrier issues titles with its key. Its code is part of the shipment key that banks check on
          Midnight.
        </p>
        <ul className="grid">
          {draft.carriers.map((row, index) => {
            const codeId = `carrier-code-${index}`;
            // A removed row has no problem: `draftProblems` leaves it out.
            const codeError = shown(`carriers.${index}.code`, row.code);
            const code = (label: string) => (
              <Field id={codeId} label={label} error={codeError}>
                <Input
                  id={codeId}
                  value={row.code}
                  onChange={(event) => patch("carriers", index, { code: event.target.value })}
                  className="max-w-48 uppercase"
                  spellCheck={false}
                  autoComplete="off"
                  maxLength={32}
                  disabled={row.removed}
                  aria-invalid={codeError ? true : undefined}
                  aria-describedby={codeError ? `${codeId}-error` : undefined}
                />
              </Field>
            );
            if (row.existing)
              return (
                <ExistingRow
                  key={row.key}
                  removed={row.removed}
                  what={`carrier ${nameOf(names, "carrier", row.key) ?? row.code}`}
                  onToggle={() => patch("carriers", index, { removed: !row.removed })}
                >
                  <NamedKey names={names} kind="carrier" value={row.key} />
                  {code(`Code of carrier ${nameOf(names, "carrier", row.key) ?? `${row.key.slice(0, 8)}…`}`)}
                </ExistingRow>
              );
            const number = newNumber("carriers", index);
            const keyId = `carrier-key-${index}`;
            const keyError = shown(`carriers.${index}.key`, row.key);
            return (
              <li key={`new-${index}`} className="grid gap-3 border-t border-line py-4 first:border-t-0">
                {code(`Code of new carrier ${number}`)}
                <Field id={keyId} label={`Key hash of new carrier ${number}`} error={keyError}>
                  <Input
                    id={keyId}
                    value={row.key}
                    onChange={(event) => patch("carriers", index, { key: event.target.value })}
                    className="type-figures"
                    spellCheck={false}
                    autoComplete="off"
                    maxLength={80}
                    aria-invalid={keyError ? true : undefined}
                    aria-describedby={keyError ? `${keyId}-error` : undefined}
                  />
                </Field>
                <div>
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    onClick={() => discard("carriers", index)}
                    aria-label={`Discard new carrier ${number}`}
                  >
                    Discard
                  </Button>
                </div>
              </li>
            );
          })}
        </ul>
        <div>
          <Button type="button" variant="secondary" onClick={() => add("carriers")}>
            Add a carrier
          </Button>
        </div>
      </fieldset>

      <fieldset className="panel grid gap-2 p-6 sm:p-8">
        <legend className="type-title float-left mb-2 w-full text-xl">Banks</legend>
        <p className="max-w-[64ch] text-muted">
          A bank in the registry may mint test deposits and confirm a sale that is settled through the banks.
        </p>
        <ul className="grid">{keyRows("banks")}</ul>
        <div>
          <Button type="button" variant="secondary" onClick={() => add("banks")}>
            Add a bank
          </Button>
        </div>
      </fieldset>

      <fieldset className="panel grid gap-4 p-6 sm:p-8">
        <legend className="type-title float-left mb-2 w-full text-xl">Admins and threshold</legend>
        <p className="max-w-[64ch] text-muted">
          The keys that may change the registry after this change, and how many of them must sign.
        </p>
        <ul className="grid">{keyRows("admins")}</ul>
        <div>
          <Button type="button" variant="secondary" onClick={() => add("admins")}>
            Add an admin
          </Button>
        </div>
        <Field
          id={thresholdId}
          label="Threshold"
          error={problems.threshold}
          hint={`Signatures needed for each later change, out of ${admins} ${admins === 1 ? "admin" : "admins"}.`}
        >
          <Input
            id={thresholdId}
            value={draft.threshold}
            onChange={(event) => setDraft((current) => ({ ...current, threshold: event.target.value }))}
            inputMode="numeric"
            className="max-w-24"
            maxLength={9}
            aria-invalid={problems.threshold ? true : undefined}
            aria-describedby={problems.threshold ? `${thresholdId}-error` : `${thresholdId}-hint`}
          />
        </Field>
      </fieldset>

      <section aria-labelledby="draft-diff" className="panel grid gap-4 p-6 sm:p-8">
        <h2 id="draft-diff" className="type-title text-xl">
          What this changes
        </h2>
        {next && diff ? (
          <>
            <DiffView diff={diff} names={names} />
            <Warnings warnings={warningsOf(next, diff)} />
          </>
        ) : (
          <p className="text-muted">Correct the marked fields to see what the draft changes.</p>
        )}
      </section>

      <fieldset className="panel grid gap-3 p-6 sm:p-8">
        <legend className="type-title float-left mb-2 w-full text-xl">Who will sign</legend>
        <p className="max-w-[64ch] text-muted">
          This change is signed by the admins of the registry as it is now: {datum.threshold} of{" "}
          {datum.admins.length}. Cardano needs a signature from every admin the transaction names, so choose
          only admins who will sign it.
        </p>
        <ul className="grid gap-3">
          {datum.admins.map((key, index) => {
            const id = `signer-${index}`;
            return (
              <li key={key} className="flex items-start gap-3">
                <Checkbox
                  id={id}
                  checked={signers.includes(key)}
                  onChange={(event) =>
                    setSigners((current) =>
                      event.target.checked ? [...current, key] : current.filter((other) => other !== key),
                    )
                  }
                  className="mt-0.5"
                />
                <label htmlFor={id} className="grid cursor-pointer gap-0.5">
                  <span className="font-medium">{nameOf(names, "admin", key) ?? `Admin ${index + 1}`}</span>
                  <Hex>{key}</Hex>
                </label>
              </li>
            );
          })}
        </ul>
        <DemoGovernanceNote />
      </fieldset>

      {attempted && blockers.length > 0 ? (
        <Notice tone="refused" role="alert">
          <strong className="font-semibold">The change cannot be built yet.</strong>
          <ul className="mt-1.5 grid list-disc gap-1 pl-5">
            {blockers.map((blocker) => (
              <li key={blocker}>{blocker}</li>
            ))}
          </ul>
        </Notice>
      ) : null}
      {build.isError ? <BuildFailed error={build.error} /> : null}

      <div className="flex flex-wrap gap-3">
        <Button type="submit" busy={build.isPending}>
          Build update
        </Button>
        <Link href="/admin/registry" className={buttonClass("secondary")}>
          Cancel
        </Link>
      </div>

      {next && diff && !diff.empty ? <ScriptPath file={JSON.stringify(datumFile(next), null, 2)} /> : null}
    </form>
  );
}

function ExistingRow({
  removed,
  what,
  onToggle,
  children,
}: {
  removed: boolean;
  /** Names the row for a screen reader: "bank Bank A (Colombo)". */
  what: string;
  onToggle: () => void;
  children: ReactNode;
}) {
  return (
    <li className="grid gap-3 border-t border-line py-4 first:border-t-0 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-start">
      <div className={removed ? "grid gap-3 opacity-60" : "grid gap-3"}>{children}</div>
      <div className="flex flex-wrap items-center gap-3">
        {removed ? <Badge tone="refused">Will be removed</Badge> : null}
        <Button
          type="button"
          variant="secondary"
          size="sm"
          onClick={onToggle}
          aria-label={removed ? `Keep ${what}` : `Remove ${what}`}
        >
          {removed ? "Keep" : "Remove"}
        </Button>
      </div>
    </li>
  );
}

function BuildFailed({ error }: { error: unknown }) {
  const queryClient = useQueryClient();
  const explained = explainError(error);
  // The registry moved on while the draft was open: reading it again starts a fresh draft.
  const moved = error instanceof ApiError && error.status === 409;
  return (
    <Notice tone="refused" role="alert" className="grid justify-items-start gap-2">
      <p>
        <strong className="font-semibold">The update was not built.</strong>{" "}
        {explained.detail ?? explained.message}
      </p>
      {explained.requestId ? (
        <p className="type-figures text-sm text-muted">Request ID: {explained.requestId}</p>
      ) : null}
      {moved ? (
        <Button
          type="button"
          variant="secondary"
          size="sm"
          onClick={() => void queryClient.invalidateQueries({ queryKey: ADMIN_REGISTRY_KEY })}
        >
          Read the registry again
        </Button>
      ) : null}
    </Notice>
  );
}

const SCRIPT_COMMAND =
  "pnpm registry:update --network preprod --datum registry-next.json --admin admin-1 --admin admin-2 --dry-run";

/** The path that needs no platform: the datum file for the script, which signs with keys in `.keys/`. */
function ScriptPath({ file }: { file: string }) {
  return (
    <section aria-labelledby="script-path" className="panel grid gap-3 p-6 sm:p-8">
      <h2 id="script-path" className="type-title text-xl">
        Or make the change with the script
      </h2>
      <p className="max-w-[68ch] text-muted">
        Save this as a file and give it to the registry script, on the machine that holds the admin keys. The
        script checks the datum again, signs with the admins you name, and sends the transaction. Run it with{" "}
        <code className="type-figures text-ink">--dry-run</code> first.
      </p>
      <pre
        tabIndex={0}
        aria-label="Datum file"
        className="type-figures max-h-80 overflow-auto rounded-control border border-line bg-wash p-4 text-sm"
      >
        {file}
      </pre>
      <div>
        <CopyButton value={file} label="Copy the datum file" copied="Datum file copied" />
      </div>
      <pre
        tabIndex={0}
        aria-label="Command"
        className="type-figures overflow-auto rounded-control border border-line bg-wash p-4 text-sm"
      >
        {SCRIPT_COMMAND}
      </pre>
    </section>
  );
}
