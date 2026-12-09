"use client";

import {
  Button,
  buttonClass,
  cn,
  Field,
  Input,
  Notice,
  PrivacyLabel,
  Select,
  Textarea,
} from "@clearshade/ui";
import { toNestErrors } from "@hookform/resolvers";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  useFieldArray,
  useForm,
  type FieldError,
  type FieldPath,
  type Resolver,
  type UseFormRegisterReturn,
} from "react-hook-form";

import { CopyButton } from "@/components/copy-button";
import { PageMasthead, PortalPage } from "@/components/page-masthead";
import { TransactionStatus } from "@/components/transaction-status";
import { explainError } from "@/lib/api/problem";
import { issueTitle, listOrganisations, MAX_BL_PDF_BYTES, type IssueResult } from "@/lib/api/titles";
import { hashPdf, PdfError } from "@/lib/pdf";

import { EMPTY_ISSUE, fieldFor, validateIssue, wordsFor, type IssueValues } from "./issue-fields";

type Path = FieldPath<IssueValues>;

type ChosenPdf = { file: File; sha256: string };

const PDF_WORDS: Record<PdfError["reason"], string> = {
  "not-pdf": "This file is not a PDF. Attach the bill of lading as a PDF.",
  "too-large": "This file is larger than 10 MB. Attach a smaller PDF.",
  empty: "This file is empty. Attach the bill of lading as a PDF.",
};
const PDF_MISSING = "Attach the bill of lading as a PDF";

export function IssueForm() {
  const queryClient = useQueryClient();
  const exporters = useQuery({
    queryKey: ["organisations", "exporter"],
    queryFn: ({ signal }) => listOrganisations("exporter", signal),
    staleTime: 5 * 60_000,
  });

  // The resolver needs the chosen organisation's name; it reads the latest list through this ref.
  const organisations = useRef(exporters.data);
  useEffect(() => {
    organisations.current = exporters.data;
  }, [exporters.data]);
  const nameOf = (id: string) => organisations.current?.find((organisation) => organisation.id === id)?.name;

  const resolver: Resolver<IssueValues> = (values, _context, options) => {
    const check = validateIssue(values, nameOf(values.holderOrganisationId));
    if (check.ok) return { values, errors: {} };
    const flat = Object.fromEntries(
      Object.entries(check.errors).map(([field, message]): [string, FieldError] => [
        field,
        { type: "validation", message },
      ]),
    );
    return { values: {}, errors: toNestErrors(flat, options) };
  };

  const form = useForm<IssueValues>({ defaultValues: EMPTY_ISSUE, resolver });
  const { register, control, handleSubmit, getFieldState, setError, reset, formState } = form;
  const containers = useFieldArray({ control, name: "containers" });

  const [pdf, setPdf] = useState<ChosenPdf | null>(null);
  const [pdfError, setPdfError] = useState<string | null>(null);
  const [hashing, setHashing] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const latestChoice = useRef(0);

  /*
   * One idempotency key per thing being issued. A second click, or a retry after the network
   * dropped, sends the same key, so the API issues one title. The key changes only when what is
   * being sent changes.
   */
  const attempt = useRef<{ fingerprint: string; key: string } | null>(null);
  const sending = useRef(false);

  const issue = useMutation({
    mutationFn: (input: { values: IssueValues; pdf: ChosenPdf }) => {
      const check = validateIssue(input.values, nameOf(input.values.holderOrganisationId));
      if (!check.ok) throw new Error("the form changed after it was checked");
      const fingerprint = `${JSON.stringify(check.request)}|${input.pdf.sha256}`;
      if (attempt.current?.fingerprint !== fingerprint)
        attempt.current = { fingerprint, key: crypto.randomUUID() };
      return issueTitle(check.request, input.pdf.file, attempt.current.key);
    },
    onSuccess: () => {
      attempt.current = null;
      void queryClient.invalidateQueries({ queryKey: ["titles"] });
    },
    onError: (error, input) => {
      // Put what the API says about a field beside that field.
      for (const item of explainError(error).fieldErrors ?? []) {
        const field = fieldFor(item.path) as Path;
        if (item.path === "document") setPdfError(PDF_MISSING);
        else setError(field, { type: "server", message: wordsFor(field, input.values, item.message) });
      }
    },
    onSettled: () => {
      sending.current = false;
    },
  });

  async function choosePdf(file: File | null) {
    const choice = ++latestChoice.current;
    setPdf(null);
    setPdfError(null);
    if (!file) return;
    setHashing(true);
    try {
      const { sha256 } = await hashPdf(file, MAX_BL_PDF_BYTES);
      if (choice === latestChoice.current) setPdf({ file, sha256 });
    } catch (error) {
      if (choice !== latestChoice.current) return;
      setPdfError(error instanceof PdfError ? PDF_WORDS[error.reason] : "This file could not be read.");
    } finally {
      if (choice === latestChoice.current) setHashing(false);
    }
  }

  const submit = handleSubmit(
    (values) => {
      if (!pdf) {
        setPdfError((current) => current ?? PDF_MISSING);
        fileInput.current?.focus();
        return;
      }
      if (sending.current) return;
      sending.current = true;
      issue.mutate({ values, pdf });
    },
    () => {
      if (!pdf) setPdfError((current) => current ?? PDF_MISSING);
    },
  );

  if (issue.isSuccess) {
    return (
      <Issued
        result={issue.data}
        onAnother={() => {
          reset(EMPTY_ISSUE);
          setPdf(null);
          setPdfError(null);
          issue.reset();
        }}
      />
    );
  }

  const failure = issue.isError ? explainError(issue.error) : null;
  const errorCount = countErrors(formState.errors) + (pdfError ? 1 : 0);
  const fieldProps = (name: Path, described?: string) => {
    const error = getFieldState(name, formState).error?.message;
    const id = idFor(name);
    return {
      id,
      error,
      input: {
        id,
        "aria-invalid": error ? true : undefined,
        "aria-describedby": error ? `${id}-error` : described ? `${id}-hint` : undefined,
      } as const,
    };
  };

  /* One labelled text input, wired to the form and to its error text. Called, not mounted. */
  function textField({
    name,
    label,
    hint,
    className,
    multiline = false,
    ...input
  }: {
    name: Path;
    label: string;
    hint?: string;
    className?: string;
    multiline?: boolean;
    type?: string;
    autoComplete?: string;
    inputMode?: "numeric" | "text";
    maxLength?: number;
    autoCapitalize?: string;
  }) {
    const props = fieldProps(name, hint);
    const registered: UseFormRegisterReturn = register(name);
    return (
      <div className={className}>
        <Field id={props.id} label={label} error={props.error} hint={hint}>
          {multiline ? (
            <Textarea {...props.input} {...registered} rows={2} maxLength={500} />
          ) : (
            <Input {...props.input} {...input} {...registered} />
          )}
        </Field>
      </div>
    );
  }

  const holder = fieldProps("holderOrganisationId", "hint");

  return (
    <PortalPage>
      <PageMasthead title="Issue a title">
        <p>Enter the bill of lading and attach its PDF. The title is issued on Cardano to the shipper.</p>
      </PageMasthead>

      <Notice className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <PrivacyLabel kind="off-chain" />
        <span>
          Only salted hashes of the bill number and of the PDF go on Cardano. The fields below stay off-chain.
        </span>
      </Notice>

      <form onSubmit={(event) => void submit(event)} noValidate className="grid gap-6">
        <Group title="Bill of lading">
          {textField({
            name: "blNumber",
            label: "Bill of lading number",
            hint: "As printed on the bill, such as SOLU2612040017.",
            autoComplete: "off",
            maxLength: 64,
          })}
          {textField({
            name: "shippedOnBoardDate",
            label: "Shipped on board",
            type: "date",
            hint: "The date the goods were loaded on the vessel.",
          })}
        </Group>

        <Group title="Voyage">
          {textField({ name: "vessel.name", label: "Vessel", autoComplete: "off", maxLength: 100 })}
          {textField({
            name: "vessel.imo",
            label: "IMO number (optional)",
            hint: "7 digits.",
            inputMode: "numeric",
            autoComplete: "off",
            maxLength: 7,
          })}
          {textField({ name: "voyage", label: "Voyage number", autoComplete: "off", maxLength: 20 })}
          <span className="max-sm:hidden" />
          {textField({
            name: "portOfLoading",
            label: "Port of loading",
            hint: "UN/LOCODE, such as LKCMB for Colombo.",
            autoComplete: "off",
            autoCapitalize: "characters",
            maxLength: 6,
          })}
          {textField({
            name: "portOfDischarge",
            label: "Port of discharge",
            hint: "UN/LOCODE, such as DEHAM for Hamburg.",
            autoComplete: "off",
            autoCapitalize: "characters",
            maxLength: 6,
          })}
        </Group>

        <Group title="Parties">
          <div>
            <Field
              id={holder.id}
              label="Shipper"
              error={holder.error}
              hint="The exporter that ships the goods. It becomes the title's first holder."
            >
              <Select
                {...holder.input}
                {...register("holderOrganisationId")}
                disabled={!exporters.data?.length}
              >
                <option value="">
                  {exporters.isPending
                    ? "Loading exporters…"
                    : exporters.data?.length
                      ? "Choose an exporter"
                      : "No exporters to choose from"}
                </option>
                {exporters.data?.map((organisation) => (
                  <option key={organisation.id} value={organisation.id}>
                    {organisation.name}
                  </option>
                ))}
              </Select>
            </Field>
            {exporters.isError ? (
              <Notice tone="refused" role="alert" className="mt-2 grid justify-items-start gap-2">
                <p>The list of exporters could not be loaded. {explainError(exporters.error).message}</p>
                <Button variant="secondary" size="sm" onClick={() => void exporters.refetch()}>
                  Try again
                </Button>
              </Notice>
            ) : exporters.data?.length === 0 ? (
              <p className="mt-2 text-sm text-muted">
                No exporter organisation is registered yet. Ask the consortium admin to add one.
              </p>
            ) : null}
          </div>
          {textField({ name: "shipper.address", label: "Shipper's address (optional)", multiline: true })}
          {textField({ name: "consignee.name", label: "Consignee", autoComplete: "off", maxLength: 200 })}
          {textField({ name: "consignee.address", label: "Consignee's address (optional)", multiline: true })}
          {textField({
            name: "notifyParty.name",
            label: "Notify party (optional)",
            autoComplete: "off",
            maxLength: 200,
          })}
          {textField({
            name: "notifyParty.address",
            label: "Notify party's address (optional)",
            multiline: true,
          })}
        </Group>

        <Group title="Containers" columns={false}>
          <ul className="grid gap-3">
            {containers.fields.map((row, index) => {
              const name = `containers.${index}.value` as const;
              const props = fieldProps(name);
              return (
                <li key={row.id} className="grid max-w-xl grid-cols-[minmax(0,1fr)_auto] items-start gap-3">
                  <Field id={props.id} label={`Container ${index + 1}`} error={props.error}>
                    <Input
                      {...props.input}
                      {...register(name)}
                      autoComplete="off"
                      autoCapitalize="characters"
                      maxLength={13}
                      placeholder="CSQU3054383"
                    />
                  </Field>
                  <Button
                    variant="ghost"
                    className="mt-[1.6rem]"
                    disabled={containers.fields.length === 1}
                    aria-label={`Remove container ${index + 1}`}
                    onClick={() => containers.remove(index)}
                  >
                    Remove
                  </Button>
                </li>
              );
            })}
          </ul>
          <div>
            <Button
              variant="secondary"
              size="sm"
              disabled={containers.fields.length >= 100}
              onClick={() => containers.append({ value: "" }, { shouldFocus: true })}
            >
              Add a container
            </Button>
          </div>
        </Group>

        <Group title="Document" columns={false}>
          <div className="grid max-w-xl grid-cols-[minmax(0,1fr)] gap-1.5">
            <label htmlFor="bl-pdf" className="block text-sm font-medium text-ink">
              Bill of lading PDF
            </label>
            <input
              ref={fileInput}
              id="bl-pdf"
              name="document"
              type="file"
              accept="application/pdf,.pdf"
              aria-invalid={pdfError ? true : undefined}
              aria-describedby={pdfError ? "bl-pdf-error" : "bl-pdf-hint"}
              onChange={(event) => void choosePdf(event.target.files?.[0] ?? null)}
              className={cn(
                "max-w-full cursor-pointer rounded-control border border-dashed border-line p-4 text-sm text-muted",
                "file:mr-3 file:h-10 file:cursor-pointer file:rounded-full file:border file:border-solid file:border-line file:bg-surface file:px-4 file:text-sm file:font-medium file:text-ink",
                "aria-invalid:border-danger",
              )}
            />
            {pdfError ? (
              <p id="bl-pdf-error" className="text-sm text-danger">
                {pdfError}
              </p>
            ) : (
              <p id="bl-pdf-hint" className="text-sm text-muted">
                A PDF of at most 10 MB. Use a fictional bill only: this is a test network.
              </p>
            )}
            <div role="status" className="grid gap-1 empty:hidden">
              {hashing ? <p className="text-sm text-muted">Reading the file…</p> : null}
              {pdf ? (
                <>
                  <p className="text-sm font-medium text-ink">SHA-256 of {pdf.file.name}</p>
                  <code className="type-figures text-[0.875rem] break-all text-ink select-all">
                    {pdf.sha256}
                  </code>
                  <p className="text-sm text-muted">
                    Worked out in your browser, so you can compare it later. The platform works out its own
                    from the file it receives.
                  </p>
                </>
              ) : null}
            </div>
          </div>
        </Group>

        <div className="grid gap-3">
          {formState.submitCount > 0 && errorCount > 0 ? (
            <Notice tone="refused" role="alert">
              {errorCount === 1 ? "1 field needs" : `${errorCount} fields need`} attention before the title
              can be issued.
            </Notice>
          ) : null}
          {failure ? (
            <Notice tone="refused" role="alert" className="grid gap-1">
              <p>
                <strong className="font-semibold">The title was not issued.</strong> {failure.message}
              </p>
              {failure.detail ? <p className="text-sm">{failure.detail}</p> : null}
              {failure.retry === "safe" ? (
                <p className="text-sm">Issuing again will not create a second title for this bill.</p>
              ) : null}
              {failure.requestId ? (
                <p className="type-figures text-sm text-muted">
                  Request ID: <span className="select-all">{failure.requestId}</span>
                </p>
              ) : null}
            </Notice>
          ) : null}
          <div className="flex flex-wrap items-center gap-3">
            <Button type="submit" size="lg" busy={issue.isPending} disabled={issue.isPending || hashing}>
              {issue.isPending ? "Issuing" : failure ? "Issue the title again" : "Issue the title"}
            </Button>
            <Link href="/carrier/titles" className={buttonClass("ghost", "lg")}>
              Cancel
            </Link>
          </div>
        </div>
      </form>
    </PortalPage>
  );
}

const idFor = (name: string) => `issue-${name.replaceAll(".", "-")}`;

function countErrors(errors: unknown): number {
  if (typeof errors !== "object" || errors === null) return 0;
  if ("message" in errors && typeof errors.message === "string") return 1;
  return Object.entries(errors as Record<string, unknown>)
    .filter(([key]) => key !== "ref" && key !== "root")
    .reduce((total, [, value]) => total + countErrors(value), 0);
}

function Group({
  title,
  columns = true,
  children,
}: {
  title: string;
  columns?: boolean;
  children: ReactNode;
}) {
  return (
    <fieldset className="panel grid min-w-0 gap-5 p-6 sm:p-8">
      <legend className="type-title float-left mb-1 w-full text-xl text-ink">{title}</legend>
      <div className={cn("grid grid-cols-[minmax(0,1fr)] gap-5", columns && "sm:grid-cols-2 sm:gap-x-6")}>
        {children}
      </div>
    </fieldset>
  );
}

function Issued({ result, onAnother }: { result: IssueResult; onAnother: () => void }) {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => heading.current?.focus(), []);

  return (
    <PortalPage>
      <PageMasthead title="Issue a title" />
      <section aria-labelledby="issued-heading" className="panel grid gap-6 p-6 sm:p-8">
        <div className="grid gap-2">
          <h2 id="issued-heading" ref={heading} tabIndex={-1} className="type-title text-2xl outline-none">
            The title is on its way to Cardano
          </h2>
          <p className="max-w-[64ch] text-muted">
            The transaction is built and signed by the platform, then confirmed by the network. The title
            appears in your list within about 30 seconds.
          </p>
        </div>

        <div className="grid gap-1.5">
          <p className="text-sm font-medium text-muted">Title ID</p>
          <div className="flex flex-wrap items-center gap-3">
            <code className="type-figures text-[0.875rem] break-all text-ink select-all">
              {result.titleId}
            </code>
            <CopyButton value={result.titleId} label="Copy the title ID" copied="Title ID copied" />
          </div>
        </div>

        <TransactionStatus transactionId={result.transactionId} label="Issue title" />

        <div className="flex flex-wrap gap-3">
          <Link href={`/carrier/titles/${result.titleId}/print`} className={buttonClass("primary", "md")}>
            Print QR code
          </Link>
          <Link href={`/carrier/titles/${result.titleId}`} className={buttonClass("secondary", "md")}>
            Open the title
          </Link>
          <Button variant="ghost" onClick={onAnother}>
            Issue another title
          </Button>
        </div>
      </section>
    </PortalPage>
  );
}
