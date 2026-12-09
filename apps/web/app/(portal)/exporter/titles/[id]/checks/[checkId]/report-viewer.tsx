"use client";

import { Badge, Button, buttonClass, Notice, Skeleton, Table, Td, Th } from "@clearshade/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useRef, useState } from "react";

import { CopyButton } from "@/components/copy-button";
import { Fact, Hex, Note } from "@/components/facts";
import { TitlePanel } from "@/components/title-panels";
import {
  CHECK_POLL_MS,
  FINAL_CHECK_STATUSES,
  getCheck,
  readReport,
  startCheck,
  type Check,
  type CheckOutcome,
  type CheckReport,
} from "@/lib/api/checks";
import type { DocumentType } from "@/lib/api/documents";
import { ApiError, explainError } from "@/lib/api/problem";
import type { TitleDetail } from "@/lib/api/titles";
import { verifyReport, type SignatureVerdict } from "@/lib/check-signature";
import { config } from "@/lib/config";
import { formatDateTime } from "@/lib/format";
import { useSession } from "@/lib/session";

import { DOCUMENT_LABEL, EXPORTER_KEY } from "../../../../exporter-labels";
import { CheckHistory, OffChainNote, PanelFailure, titleHref, TitleScreen } from "../../title-parts";
import { fieldLabel, RULE_FIELDS, RULE_TEXT } from "./report-words";

/*
 * One AI document check: its progress while it runs, then its signed report (DESIGN §10.4).
 *
 * Everything in a report that came from a document (a value, a quote, an instruction found in the
 * text) is untrusted. It is drawn as plain text only: no HTML, no link is ever made from it
 * (threats T14, T19).
 *
 * The outcome shown is the report's `outcome`, which the rules engine sets. Nothing the model
 * wrote is shown as a decision (DESIGN §10.1).
 */

export const checkKey = (id: string) => ["exporter", "check", id] as const;

export function CheckReportView({ id, checkId }: { id: string; checkId: string }) {
  return (
    <TitleScreen
      id={id}
      heading="Document check"
      intro={<OffChainNote>Shared only with you and the bank you choose to send it to.</OffChainNote>}
    >
      {(title) => <Body title={title} checkId={checkId} />}
    </TitleScreen>
  );
}

function Body({ title, checkId }: { title: TitleDetail; checkId: string }) {
  const check = useQuery({
    queryKey: checkKey(checkId),
    queryFn: ({ signal }) => getCheck(checkId, signal),
    refetchInterval: (query) =>
      query.state.data && FINAL_CHECK_STATUSES.includes(query.state.data.status) ? false : CHECK_POLL_MS,
  });

  const missing =
    (check.error instanceof ApiError && check.error.status === 404) ||
    (check.data !== undefined && check.data.titleId !== title.id);
  if (missing) {
    return (
      <TitlePanel id="check-heading" heading="No such check">
        <p className="text-muted">
          There is no check with this ID for this title. Open one from the title’s check history.
        </p>
        <div>
          <Link href={`${titleHref(title.id)}/documents`} className={buttonClass("secondary", "md")}>
            Documents and checks
          </Link>
        </div>
      </TitlePanel>
    );
  }
  if (!check.data) {
    return (
      <TitlePanel id="check-heading" heading="Check">
        {check.isError ? (
          <PanelFailure what="The check" error={check.error} retry={() => void check.refetch()} />
        ) : (
          <div role="status" className="grid gap-3">
            <span className="sr-only">Loading the check</span>
            <Skeleton className="h-6 w-1/2" />
            <Skeleton className="h-5 w-3/4" />
          </div>
        )}
      </TitlePanel>
    );
  }

  const data = check.data;
  return (
    <>
      {data.status === "completed" ? (
        <Completed check={data} title={title} />
      ) : data.status === "failed" ? (
        <Failed title={title} />
      ) : (
        <Running status={data.status} />
      )}
      <CheckHistory titleId={title.id} currentId={data.id} />
    </>
  );
}

const RUNNING: Record<string, { now: string; detail: string }> = {
  queued: { now: "Waiting to start", detail: "The check is in the queue." },
  extracting: {
    now: "Reading 4 documents",
    detail:
      "Each value is read with the exact words it came from, then looked up in the document’s own text.",
  },
  extracted: { now: "Applying the rules", detail: "The documents are read. The rules are comparing them." },
};

function Running({ status }: { status: Check["status"] }) {
  const words = RUNNING[status] ?? RUNNING.queued!;
  return (
    <TitlePanel id="check-heading" heading="Check in progress" privacy="off-chain">
      <div role="status" aria-live="polite" className="flex items-center gap-3">
        <span aria-hidden className="spinner" />
        <p className="font-medium text-ink">{words.now}</p>
      </div>
      <p className="text-muted">{words.detail} This page updates by itself.</p>
    </TitlePanel>
  );
}

/** Starts a new check on the documents as they are now, and goes to it. */
function useRerun(titleId: string) {
  const router = useRouter();
  const queryClient = useQueryClient();
  const [starting, setStarting] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const attempt = useRef<string | null>(null);

  async function rerun() {
    if (starting) return;
    setStarting(true);
    setFailure(null);
    attempt.current ??= crypto.randomUUID();
    try {
      const { checkId } = await startCheck(titleId, attempt.current);
      attempt.current = null;
      void queryClient.invalidateQueries({ queryKey: EXPORTER_KEY });
      router.push(`${titleHref(titleId)}/checks/${checkId}`);
    } catch (error) {
      const explained = explainError(error);
      setFailure([explained.message, explained.detail].filter(Boolean).join(" "));
      setStarting(false);
    }
  }
  return { rerun, starting, failure };
}

function Failed({ title }: { title: TitleDetail }) {
  const { rerun, starting, failure } = useRerun(title.id);
  return (
    <TitlePanel id="check-heading" heading="The check could not be run" privacy="off-chain">
      <Notice tone="refused">
        The documents could not be read this time. No report was made and nothing was shared. Your documents
        are still stored.
      </Notice>
      <div>
        <Button onClick={() => void rerun()} busy={starting}>
          Run the check again
        </Button>
      </div>
      {failure ? (
        <Notice tone="refused" role="alert">
          <strong className="font-semibold">The check was not started.</strong> {failure}
        </Notice>
      ) : null}
    </TitlePanel>
  );
}

type Rule = CheckReport["rules"][number];
type ReadStatus = NonNullable<Check["extraction"]>["documents"][number]["status"];

const OUTCOME: Record<CheckOutcome, { title: string; tone: "ok" | "refused" | "neutral" }> = {
  pass: { title: "Passed", tone: "ok" },
  fail: { title: "Failed", tone: "refused" },
  needs_review: { title: "Needs review", tone: "neutral" },
};

const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

function Completed({ check, title }: { check: Check; title: TitleDetail }) {
  const session = useSession();
  const isHolder = session.data?.organisation.id === title.holder.organisationId;
  const report = readReport(check.report);

  if (!report) {
    return (
      <>
        <TitlePanel id="check-heading" heading="Report" privacy="off-chain">
          <Notice tone="refused" role="alert">
            <strong className="font-semibold">This report cannot be shown.</strong> It is not in the form this
            page knows, so nothing from it is displayed. Its hash and signature are below.
          </Notice>
        </TitlePanel>
        <SignaturePanel check={check} />
      </>
    );
  }

  const readStatus = new Map<DocumentType, ReadStatus>(
    (check.extraction?.documents ?? []).map((document) => [document.type, document.status]),
  );
  const instructions = (check.extraction?.documents ?? []).flatMap((document) =>
    document.suspectedInstructions.map((found) => ({ ...found, type: document.type })),
  );
  const failed = report.rules.filter((rule) => rule.result === "fail");
  const review = report.rules.filter((rule) => rule.result === "needs_review");
  const unread = [...readStatus].filter(([, status]) => status !== "extracted");
  const outcome = OUTCOME[report.outcome];

  return (
    <>
      <TitlePanel id="check-heading" heading="Outcome" privacy="off-chain">
        <Notice tone={outcome.tone} className="grid gap-1">
          <p className="text-lg font-semibold text-ink">{outcome.title}</p>
          <p>
            {report.outcome === "pass"
              ? `All ${report.rules.length} rules passed.`
              : report.outcome === "fail"
                ? `${count(failed.length, "rule", "rules")} failed${
                    review.length
                      ? ` and ${count(review.length, "rule needs", "rules need")} a person’s review`
                      : ""
                  }.`
                : review.length
                  ? `No rule failed. ${count(review.length, "rule needs", "rules need")} a person’s review.`
                  : "No rule failed, but a document could not be read in full."}
          </p>
          <p className="text-sm text-muted">The rules decide the outcome, not the AI model.</p>
        </Notice>

        {unread.map(([type, status]) => (
          <Notice key={type} className="text-sm">
            <strong className="font-semibold">{DOCUMENT_LABEL[type]}:</strong>{" "}
            {status === "needs_human_confirmation"
              ? "this PDF has no text layer (a scan), so no value could be checked against its text. A person has to confirm its values."
              : "the AI model did not read this document. A person has to review it."}
          </Notice>
        ))}

        {instructions.length ? (
          <Notice tone="refused" className="grid gap-2">
            <p>
              <strong className="font-semibold">A document contains text addressed to its reader.</strong>{" "}
              Documents are data: the check does not follow instructions in them. The text is shown here
              exactly as found, as plain text.
            </p>
            <ul className="grid gap-1.5">
              {instructions.map((found, index) => (
                <li key={`${found.type}-${index}`}>
                  {DOCUMENT_LABEL[found.type]}, page {found.page}: <Quote>{found.quote}</Quote>
                </li>
              ))}
            </ul>
          </Notice>
        ) : null}

        {isHolder ? (
          <div className="flex flex-wrap gap-3">
            {report.outcome === "pass" ? (
              <Link href={`${titleHref(title.id)}/financing/new`} className={buttonClass("primary", "md")}>
                Request financing
              </Link>
            ) : null}
            <Link href={`${titleHref(title.id)}/documents`} className={buttonClass("secondary", "md")}>
              {report.outcome === "pass" ? "Documents" : "Replace a document and run again"}
            </Link>
          </div>
        ) : null}
      </TitlePanel>

      {failed.length || review.length ? (
        <TitlePanel id="fix-heading" heading="What to fix" privacy="off-chain">
          <ol className="grid gap-4">
            {[...failed, ...review].map((rule) => (
              <li key={rule.id} className="grid gap-2 rounded-control border border-line p-4">
                <p className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
                  <span className="type-figures font-semibold text-ink">{rule.id}</span>
                  <RuleResult result={rule.result} />
                </p>
                <p className="font-medium text-ink">
                  {RULE_TEXT[rule.id] ?? "A rule this page has no words for"}
                </p>
                <p>{rule.detail}</p>
                <Involved rule={rule} report={report} />
              </li>
            ))}
          </ol>
        </TitlePanel>
      ) : null}

      <TitlePanel id="rules-heading" heading={`Rules (ruleset ${report.rulesetVersion})`} privacy="off-chain">
        <Table>
          <caption className="sr-only">Each rule of the ruleset with its result for these documents</caption>
          <thead>
            <tr>
              <Th>Rule</Th>
              <Th>What it checks</Th>
              <Th>Result</Th>
              <Th>Detail</Th>
            </tr>
          </thead>
          <tbody>
            {report.rules.map((rule) => (
              <tr key={rule.id}>
                <Td className="whitespace-nowrap">{rule.id}</Td>
                <Td className="min-w-[16rem] font-sans">{RULE_TEXT[rule.id] ?? "—"}</Td>
                <Td className="whitespace-nowrap">
                  <RuleResult result={rule.result} />
                </Td>
                <Td className="min-w-[16rem] font-sans">{rule.detail}</Td>
              </tr>
            ))}
          </tbody>
        </Table>
      </TitlePanel>

      <TitlePanel id="fields-heading" heading="What was read from each document" privacy="off-chain">
        <p className="max-w-[70ch] text-muted">
          Every value is shown beside the words it was read from. “Grounded” means those words are in the
          PDF’s own text on that page and the value is in those words. A value that is not grounded is never
          used by a rule.
        </p>
        {report.documents.map((document) => (
          <DocumentFields
            key={document.type}
            document={document}
            readStatus={readStatus.get(document.type)}
          />
        ))}
      </TitlePanel>

      <SignaturePanel check={check} />

      <TitlePanel id="meta-heading" heading="About this check" privacy="off-chain">
        <dl>
          <Fact term="Model">
            <p className="type-figures">{report.model}</p>
            <Note>The model reads the documents. It does not decide the outcome.</Note>
          </Fact>
          <Fact term="Ruleset">
            <p className="type-figures">{report.rulesetVersion}</p>
          </Fact>
          <Fact term="Created">
            <p>
              <time dateTime={report.createdAt}>{formatDateTime(report.createdAt)}</time>
            </p>
          </Fact>
          <Fact term="Sanctions screening">
            <p>
              {report.sanctions?.result === "clear"
                ? "No potential match"
                : report.sanctions?.result === "potential_match"
                  ? "Potential match: for a person to review"
                  : "Not screened"}
            </p>
            {report.sanctions?.listsVersion ? <Note>Lists of {report.sanctions.listsVersion}.</Note> : null}
          </Fact>
        </dl>
      </TitlePanel>
    </>
  );
}

/** Words copied from a document. Always text: never HTML, never a link. */
function Quote({ children }: { children: string }) {
  return <q className="type-figures text-[0.9375rem] break-words text-ink">{children}</q>;
}

function RuleResult({ result }: { result: Rule["result"] }) {
  if (result === "pass") return <Badge tone="ok">Pass</Badge>;
  if (result === "fail") return <Badge tone="refused">Fail</Badge>;
  return <Badge tone="accent">Needs review</Badge>;
}

/** The fields a rule turned on, each with the words it was read from. */
function Involved({ rule, report }: { rule: Rule; report: CheckReport }) {
  const refs = RULE_FIELDS[rule.id] ?? [];
  const rows = refs.flatMap(([type, name]) => {
    const fields = report.documents.find((document) => document.type === type)?.fields ?? {};
    const names = name.endsWith("[") ? Object.keys(fields).filter((key) => key.startsWith(name)) : [name];
    return names.map((key) => ({ type, name: key, field: fields[key] }));
  });
  if (rows.length === 0) return null;
  return (
    <ul className="grid gap-1.5 border-t border-line/70 pt-3 text-[0.9375rem]">
      {rows.map(({ type, name, field }) => (
        <li key={`${type}.${name}`}>
          <span className="text-muted">
            {DOCUMENT_LABEL[type]}, {fieldLabel(name).toLowerCase()}:
          </span>{" "}
          {field?.quote ? (
            <>
              <Quote>{field.quote}</Quote>
              {field.page ? <span className="text-muted"> (page {field.page})</span> : null}
              {field.grounded ? null : <span className="text-muted"> · not grounded</span>}
            </>
          ) : (
            <span>not found in the document text</span>
          )}
        </li>
      ))}
    </ul>
  );
}

function DocumentFields({
  document,
  readStatus,
}: {
  document: CheckReport["documents"][number];
  readStatus: ReadStatus | undefined;
}) {
  const label = DOCUMENT_LABEL[document.type];
  const scanned = readStatus === "needs_human_confirmation";
  return (
    <section aria-label={label} className="grid grid-cols-[minmax(0,1fr)] gap-2.5">
      <h3 className="font-semibold text-ink">{label}</h3>
      <p className="text-sm text-muted">
        SHA-256 of the file read: <Hex className="text-[0.8125rem] text-muted">{document.sha256}</Hex>
      </p>
      <Table>
        <caption className="sr-only">{label}: each field with its value, source quote and page</caption>
        <thead>
          <tr>
            <Th>Field</Th>
            <Th>Value</Th>
            <Th>Source quote</Th>
            <Th>Page</Th>
            <Th>Grounded</Th>
          </tr>
        </thead>
        <tbody>
          {Object.entries(document.fields).map(([name, field]) => (
            <tr key={name}>
              <Td className="font-sans whitespace-nowrap">{fieldLabel(name)}</Td>
              <Td className="min-w-[9rem] break-words">
                {field.value ?? <span className="text-muted">None</span>}
              </Td>
              <Td className="min-w-[14rem]">
                {field.quote ? <Quote>{field.quote}</Quote> : <span className="text-muted">None</span>}
              </Td>
              <Td>{field.page ?? <span className="text-muted">None</span>}</Td>
              <Td className="whitespace-nowrap">
                {field.grounded ? (
                  <Badge tone="ok">Grounded</Badge>
                ) : scanned ? (
                  <Badge tone="accent">Needs human confirmation</Badge>
                ) : (
                  <Badge tone="refused">Not found in the document text</Badge>
                )}
              </Td>
            </tr>
          ))}
        </tbody>
      </Table>
    </section>
  );
}

const VERDICT: Record<
  SignatureVerdict["state"],
  { title: string; tone: "ok" | "refused" | "neutral"; detail: string }
> = {
  valid: {
    title: "Valid",
    tone: "ok",
    detail:
      "The report on this page hashes to the value below, and the signature over that hash is the key’s.",
  },
  "hash-mismatch": {
    title: "The report does not match its hash",
    tone: "refused",
    detail: "The report on this page is not the one that was hashed and signed. Do not rely on it.",
  },
  invalid: {
    title: "Not valid",
    tone: "refused",
    detail: "The signature is not this key’s signature over the report’s hash. Do not rely on this report.",
  },
  unsupported: {
    title: "Not checked: this browser cannot check Ed25519 signatures",
    tone: "neutral",
    detail: "The report does match its hash. Open this page in a current browser to check the signature too.",
  },
};

function SignaturePanel({ check }: { check: Check }) {
  const { report, reportHash, signature, publicKey } = check;
  const signed = report !== undefined && reportHash && signature && publicKey;
  // Worked out in this browser from the report itself. No request is made.
  const verdict = useQuery({
    queryKey: ["check-signature", check.id, reportHash, signature, publicKey],
    queryFn: () =>
      verifyReport({ report, reportHash: reportHash!, signature: signature!, publicKey: publicKey! }),
    enabled: Boolean(signed),
    staleTime: Infinity,
    retry: false,
  });

  if (!signed) {
    return (
      <TitlePanel id="signature-heading" heading="Signature" privacy="off-chain">
        <Notice tone="refused">
          <strong className="font-semibold">This report has no signature.</strong> The platform sent no hash,
          signature or key with it. Do not rely on it.
        </Notice>
      </TitlePanel>
    );
  }

  const words = verdict.data ? VERDICT[verdict.data.state] : undefined;
  const published = config.checkerPublicKey;
  // A valid signature says the key signed the report. Whose key it is has to come from elsewhere.
  const foreignKey = published !== null && published !== publicKey;

  return (
    <TitlePanel id="signature-heading" heading="Signature" privacy="off-chain">
      <div role="status" aria-live="polite">
        {words ? (
          <Notice
            tone={foreignKey && verdict.data?.state === "valid" ? "refused" : words.tone}
            className="grid gap-1"
          >
            <p className="font-semibold text-ink">Signature: {words.title}</p>
            <p>{words.detail}</p>
            {verdict.data?.state === "valid" ? (
              foreignKey ? (
                <p>
                  <strong className="font-semibold">
                    But the key is not the checker key this site publishes.
                  </strong>{" "}
                  Do not rely on this report.
                </p>
              ) : published ? (
                <p>The key is the checker key this site publishes.</p>
              ) : (
                <p className="text-sm text-muted">
                  The key came from the platform with the report. A bank compares it with the checker key in
                  its own configuration.
                </p>
              )
            ) : null}
          </Notice>
        ) : verdict.isError ? (
          <Notice tone="refused">The signature could not be checked in this browser.</Notice>
        ) : (
          <p className="text-muted">Checking the signature in your browser…</p>
        )}
      </div>

      <dl>
        <Fact term="Report hash">
          <Hex>{reportHash}</Hex>
          <CopyButton value={reportHash} label="Copy the report hash" copied="Report hash copied" />
          <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-muted">
            <Badge tone="cardano">Public on Cardano once a bank pledges the title</Badge>
            <span>Only this hash. The report itself stays off-chain.</span>
          </p>
        </Fact>
        <Fact term="Signature">
          <Hex>{signature}</Hex>
          <Note>Ed25519, over the 32 bytes of the report hash.</Note>
        </Fact>
        <Fact term="Checker public key">
          <Hex>{publicKey}</Hex>
        </Fact>
      </dl>
      <Note>
        The hash is BLAKE2b-256 of the report written as canonical JSON (RFC 8785). Both checks ran in your
        browser on the report shown on this page.
      </Note>
    </TitlePanel>
  );
}
