"use client";

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogTrigger,
  Badge,
  Button,
  buttonClass,
  Checkbox,
  Dialog,
  DialogContent,
  DialogTrigger,
  EmptyState,
  ErrorState,
  Field,
  Input,
  Notice,
  PrivacyLabel,
  Skeleton,
  Table,
  Td,
  Th,
} from "@clearshade/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState, type FormEvent } from "react";

import { CopyButton } from "@/components/copy-button";
import { PageMasthead, PortalPage } from "@/components/page-masthead";
import {
  CARRIER_SCOPES,
  createApiKey,
  listApiKeys,
  NewApiKeySchema,
  revokeApiKey,
  scopeLabel,
  type ApiKey,
} from "@/lib/api/api-keys";
import { explainError } from "@/lib/api/problem";
import { formatDateTime } from "@/lib/format";
import { useSession } from "@/lib/session";

const KEYS = ["api-keys"] as const;

export function ApiKeys() {
  const session = useSession();
  const keys = useQuery({ queryKey: KEYS, queryFn: ({ signal }) => listApiKeys(signal) });
  // The API decides who may manage keys. The page only hides the controls when the API has said no.
  const readOnly = session.data?.orgAdmin === false;

  return (
    <PortalPage>
      <PageMasthead title="API keys">
        <p>Keys that let your own systems issue titles for your organisation, without a person signing in.</p>
        <PrivacyLabel kind="off-chain" />
        {readOnly ? null : <CreateKey />}
      </PageMasthead>

      {readOnly ? (
        <Notice>
          Only your organisation&rsquo;s admin can create or revoke keys. You can see which keys exist.
        </Notice>
      ) : null}

      {keys.isPending ? (
        <div role="status" className="panel grid gap-4 p-5">
          <span className="sr-only">Loading API keys</span>
          {Array.from({ length: 3 }, (_, row) => (
            <Skeleton key={row} className="h-6 w-full" />
          ))}
        </div>
      ) : keys.isError ? (
        <KeysError error={keys.error} onRetry={() => void keys.refetch()} />
      ) : keys.data.length === 0 ? (
        <EmptyState title="No API keys yet">
          <p>
            Create a key for each system that issues titles, such as your booking system. A key can be revoked
            at any time.
          </p>
        </EmptyState>
      ) : (
        <Table aria-label="API keys">
          <thead>
            <tr>
              <Th>Name</Th>
              <Th>Key</Th>
              <Th>May</Th>
              <Th>Created</Th>
              <Th>Last used</Th>
              <Th>State</Th>
            </tr>
          </thead>
          <tbody>
            {keys.data.map((key) => (
              <KeyRow key={key.id} apiKey={key} readOnly={readOnly} />
            ))}
          </tbody>
        </Table>
      )}
    </PortalPage>
  );
}

function KeyRow({ apiKey, readOnly }: { apiKey: ApiKey; readOnly: boolean }) {
  const queryClient = useQueryClient();
  const revoke = useMutation({
    mutationFn: () => revokeApiKey(apiKey.id),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: KEYS }),
  });
  const failure = revoke.isError ? explainError(revoke.error) : null;

  return (
    <tr className="align-top">
      <Td className="font-medium">{apiKey.name}</Td>
      <Td>
        <span className="whitespace-nowrap">
          {apiKey.prefix}
          <span aria-hidden>…</span>
        </span>
        <span className="sr-only">, the rest is not stored</span>
      </Td>
      <Td>
        <ul className="grid gap-0.5">
          {apiKey.scopes.map((scope) => (
            <li key={scope}>{scopeLabel(scope)}</li>
          ))}
        </ul>
      </Td>
      <Td className="whitespace-nowrap">{formatDateTime(apiKey.createdAt)}</Td>
      <Td className="whitespace-nowrap">{apiKey.lastUsedAt ? formatDateTime(apiKey.lastUsedAt) : "Never"}</Td>
      <Td>
        {apiKey.revokedAt ? (
          <Badge>Revoked</Badge>
        ) : (
          <div className="grid justify-items-start gap-2">
            <Badge tone="ok">Active</Badge>
            {readOnly ? null : (
              <AlertDialog>
                <AlertDialogTrigger asChild>
                  <Button
                    variant="danger"
                    size="sm"
                    busy={revoke.isPending}
                    aria-label={`Revoke the key ${apiKey.name}`}
                  >
                    Revoke
                  </Button>
                </AlertDialogTrigger>
                <AlertDialogContent
                  title="Revoke this key?"
                  description={
                    <>
                      Any system that uses &ldquo;{apiKey.name}&rdquo; stops working at once. This cannot be
                      undone; you can create a new key instead.
                    </>
                  }
                >
                  <AlertDialogCancel className={buttonClass("secondary", "md")}>Cancel</AlertDialogCancel>
                  <AlertDialogAction className={buttonClass("danger", "md")} onClick={() => revoke.mutate()}>
                    Revoke the key
                  </AlertDialogAction>
                </AlertDialogContent>
              </AlertDialog>
            )}
            {failure ? (
              <Notice tone="refused" role="alert" className="text-sm">
                <strong className="font-semibold">Not revoked.</strong> {failure.message}
              </Notice>
            ) : null}
          </div>
        )}
      </Td>
    </tr>
  );
}

type Draft = { name: string; scopes: string[] };
const EMPTY_DRAFT: Draft = { name: "", scopes: ["title:issue"] };

/**
 * Creates a key and shows it once. The key is held in this component's state only, and only while
 * the dialog is open: it is not put in the query cache, a URL or storage, and closing the dialog
 * drops it.
 */
function CreateKey() {
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<Draft>(EMPTY_DRAFT);
  const [errors, setErrors] = useState<{ name?: string; scopes?: string }>({});
  const [sending, setSending] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [created, setCreated] = useState<{ name: string; key: string } | null>(null);

  function change(next: boolean) {
    setOpen(next);
    if (!next) {
      // Closing forgets the key and the form.
      setCreated(null);
      setDraft(EMPTY_DRAFT);
      setErrors({});
      setFailure(null);
    }
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (sending) return;
    const parsed = NewApiKeySchema.safeParse(draft);
    if (!parsed.success) {
      const found: { name?: string; scopes?: string } = {};
      for (const issue of parsed.error.issues) {
        const field = issue.path[0];
        if (field === "name") found.name ??= "Give the key a name, such as the system that will use it";
        if (field === "scopes") found.scopes ??= "Choose at least one thing the key may do";
      }
      setErrors(found);
      return;
    }
    setErrors({});
    setFailure(null);
    setSending(true);
    try {
      const key = await createApiKey(parsed.data);
      setCreated({ name: key.name, key: key.key });
      void queryClient.invalidateQueries({ queryKey: KEYS });
    } catch (error) {
      setFailure(explainError(error).message);
    } finally {
      setSending(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={change}>
      {/* As the dialog's trigger, the button gets the focus back when the dialog closes. */}
      <DialogTrigger asChild>
        <Button>Create a key</Button>
      </DialogTrigger>
      {created ? (
        <DialogContent
          title="Copy your new key"
          description={
            <>
              This is the key &ldquo;{created.name}&rdquo;. Store it in your system&rsquo;s secret store now.
            </>
          }
          // A click outside must not throw away a key that has not been copied yet.
          onInteractOutside={(event) => event.preventDefault()}
        >
          <div className="grid gap-4">
            <code
              aria-label="The new API key"
              className="type-figures rounded-control bg-wash p-3 text-[0.875rem] break-all text-ink select-all"
            >
              {created.key}
            </code>
            <Notice tone="refused">
              <strong className="font-semibold">You will not see this key again.</strong> ClearShade stores
              only a hash of it. If it is lost, revoke it and create a new one.
            </Notice>
            <div className="flex flex-wrap justify-end gap-3">
              <CopyButton value={created.key} label="Copy the new API key" copied="Key copied" size="md">
                Copy the key
              </CopyButton>
              <Button onClick={() => change(false)}>Done</Button>
            </div>
          </div>
        </DialogContent>
      ) : (
        <DialogContent
          title="Create a key"
          description="A key acts for your organisation. Give each system its own, so one can be revoked without stopping the others."
        >
          <form onSubmit={(event) => void submit(event)} noValidate className="grid gap-5">
            <Field id="key-name" label="Name" error={errors.name} hint="For example: Booking system.">
              <Input
                id="key-name"
                value={draft.name}
                maxLength={80}
                autoComplete="off"
                aria-invalid={errors.name ? true : undefined}
                aria-describedby={errors.name ? "key-name-error" : "key-name-hint"}
                onChange={(event) => setDraft((current) => ({ ...current, name: event.target.value }))}
              />
            </Field>

            <fieldset
              className="grid gap-2"
              aria-describedby={errors.scopes ? "key-scopes-error" : undefined}
            >
              <legend className="mb-2 text-sm font-medium text-ink">What the key may do</legend>
              {CARRIER_SCOPES.map(({ scope, label }) => (
                <label key={scope} className="flex min-h-9 cursor-pointer items-center gap-3">
                  <Checkbox
                    checked={draft.scopes.includes(scope)}
                    onChange={(event) =>
                      setDraft((current) => ({
                        ...current,
                        scopes: event.target.checked
                          ? [...current.scopes, scope]
                          : current.scopes.filter((item) => item !== scope),
                      }))
                    }
                  />
                  {label}
                </label>
              ))}
              {errors.scopes ? (
                <p id="key-scopes-error" className="text-sm text-danger">
                  {errors.scopes}
                </p>
              ) : null}
            </fieldset>

            {failure ? (
              <Notice tone="refused" role="alert">
                <strong className="font-semibold">The key was not created.</strong> {failure}
              </Notice>
            ) : null}

            <div className="flex flex-wrap justify-end gap-3">
              <Button variant="secondary" onClick={() => change(false)}>
                Cancel
              </Button>
              <Button type="submit" busy={sending}>
                Create the key
              </Button>
            </div>
          </form>
        </DialogContent>
      )}
    </Dialog>
  );
}

function KeysError({ error, onRetry }: { error: unknown; onRetry: () => void }) {
  const { message, requestId, retry } = explainError(error);
  return (
    <ErrorState
      title="The API keys could not be loaded"
      message={message}
      requestId={requestId}
      onRetry={retry === "safe" ? onRetry : undefined}
    />
  );
}
