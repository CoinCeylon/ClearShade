"use client";

import { Button, cn, Notice } from "@clearshade/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useRouter } from "next/navigation";
import { useRef, useState, type DragEvent } from "react";

import { Hex } from "@/components/facts";
import { TitlePanel } from "@/components/title-panels";
import { startCheck } from "@/lib/api/checks";
import {
  DOCUMENT_TYPES,
  listDocuments,
  MAX_DOCUMENT_BYTES,
  uploadDocument,
  type DocumentType,
  type TradeDocument,
} from "@/lib/api/documents";
import { explainError } from "@/lib/api/problem";
import type { TitleDetail } from "@/lib/api/titles";
import { config } from "@/lib/config";
import { formatBytes, formatDateTime } from "@/lib/format";
import { hashPdf, PdfError } from "@/lib/pdf";
import { useSession } from "@/lib/session";

import { DOCUMENT_LABEL, DOCUMENT_NOUN, EXPORTER_KEY } from "../../../exporter-labels";
import {
  CheckHistory,
  linkClass,
  OffChainNote,
  PanelFailure,
  PanelLoading,
  titleHref,
  TitleScreen,
} from "../title-parts";

/*
 * The four trade documents of a title, and the button that starts the AI check on them
 * (DESIGN §10.1 "Ingest").
 *
 * Each file is hashed in the browser before it is sent, and the platform's answer carries the
 * hash of what it stored. If the two differ, the platform did not store the file that was chosen:
 * the slot says so and no check can be started until the document is uploaded again.
 */

export const documentsKey = (titleId: string) => ["exporter", "documents", titleId] as const;

/** What is happening to one slot in this browser, beyond what the platform has stored. */
type Local =
  | { state: "reading"; fileName: string }
  | { state: "uploading"; fileName: string }
  | { state: "refused"; message: string }
  | { state: "failed"; file: File; sha256: string; key: string; message: string }
  | { state: "mismatch"; fileName: string; local: string; stored: string };

const REFUSED: Record<PdfError["reason"], string> = {
  "not-pdf": "This file is not a PDF. Only PDF files can be uploaded.",
  "too-large": "This file is larger than 10 MB. Upload a smaller PDF.",
  empty: "This file is empty.",
};

export function TitleDocuments({ id }: { id: string }) {
  return (
    <TitleScreen
      id={id}
      heading="Documents"
      intro={<OffChainNote>Stored encrypted, shared only with the parties to this trade.</OffChainNote>}
    >
      {(title) => <Body title={title} />}
    </TitleScreen>
  );
}

function Body({ title }: { title: TitleDetail }) {
  const session = useSession();
  const router = useRouter();
  const queryClient = useQueryClient();
  const documents = useQuery({
    queryKey: documentsKey(title.id),
    queryFn: ({ signal }) => listDocuments(title.id, signal),
  });
  const [local, setLocal] = useState<Partial<Record<DocumentType, Local>>>({});
  const [starting, setStarting] = useState(false);
  const [failure, setFailure] = useState<{ message: string; detail?: string | undefined } | null>(null);
  // One idempotency key per press of "Run check", kept until that check has started.
  const attempt = useRef<string | null>(null);
  // The latest choice for each slot: an older file that finishes later must not overwrite it.
  const latest = useRef<Partial<Record<DocumentType, number>>>({});

  const me = session.data?.organisation.id;
  const isHolder = me === title.holder.organisationId;
  const stored = (type: DocumentType) => documents.data?.find((document) => document.type === type);
  const set = (type: DocumentType, next: Local | undefined) =>
    setLocal((current) => {
      const rest = { ...current };
      if (next) rest[type] = next;
      else delete rest[type];
      return rest;
    });

  async function send(type: DocumentType, file: File, sha256: string, key: string, choice: number) {
    const current = () => latest.current[type] === choice;
    set(type, { state: "uploading", fileName: file.name });
    try {
      const uploaded = await uploadDocument(title.id, type, file, key);
      await queryClient.invalidateQueries({ queryKey: documentsKey(title.id) });
      if (!current()) return;
      // The platform says what it stored. Anything but the file that was chosen is an error.
      if (uploaded.sha256 !== sha256)
        set(type, { state: "mismatch", fileName: file.name, local: sha256, stored: uploaded.sha256 });
      else set(type, undefined);
    } catch (error) {
      if (current()) set(type, { state: "failed", file, sha256, key, message: explainError(error).message });
    }
  }

  async function choose(type: DocumentType, file: File | undefined) {
    if (!file) return;
    const choice = (latest.current[type] ?? 0) + 1;
    latest.current[type] = choice;
    setFailure(null);
    set(type, { state: "reading", fileName: file.name });
    let sha256: string;
    try {
      ({ sha256 } = await hashPdf(file, MAX_DOCUMENT_BYTES));
    } catch (error) {
      if (latest.current[type] === choice)
        set(type, {
          state: "refused",
          message: error instanceof PdfError ? REFUSED[error.reason] : "This file could not be read.",
        });
      return;
    }
    if (latest.current[type] !== choice) return;
    await send(type, file, sha256, crypto.randomUUID(), choice);
  }

  const missing = DOCUMENT_TYPES.filter((type) => !stored(type));
  const busy = DOCUMENT_TYPES.some((type) => ["reading", "uploading"].includes(local[type]?.state ?? ""));
  const mismatched = DOCUMENT_TYPES.filter((type) => local[type]?.state === "mismatch");
  const blocked = !isHolder
    ? "Only the holder of the title can run a check on its documents."
    : documents.data === undefined
      ? "The documents are still loading."
      : mismatched.length
        ? `Upload the ${mismatched.map((type) => DOCUMENT_NOUN[type]).join(" and the ")} again: the platform did not store the file you chose.`
        : busy
          ? "Wait for the upload to finish."
          : missing.length
            ? `Upload all four documents to run the check. Still missing: ${missing.map((type) => DOCUMENT_NOUN[type]).join(", ")}.`
            : null;

  async function run() {
    if (starting || blocked) return;
    setStarting(true);
    setFailure(null);
    attempt.current ??= crypto.randomUUID();
    try {
      const { checkId } = await startCheck(title.id, attempt.current);
      attempt.current = null;
      void queryClient.invalidateQueries({ queryKey: EXPORTER_KEY });
      router.push(`${titleHref(title.id)}/checks/${checkId}`);
    } catch (error) {
      const explained = explainError(error);
      setFailure({ message: explained.message, detail: explained.detail });
      setStarting(false);
    }
  }

  return (
    <>
      <TitlePanel id="documents-heading" heading="Trade documents" privacy="off-chain">
        {documents.data === undefined ? (
          documents.isError ? (
            <PanelFailure
              what="The documents"
              error={documents.error}
              retry={() => void documents.refetch()}
            />
          ) : (
            <PanelLoading what="the documents" />
          )
        ) : (
          <>
            <p className="max-w-[70ch] text-muted">
              PDF only, at most 10 MB each. Use fictional documents only: this is a test network. A new upload
              replaces the one before it.
            </p>
            <ul className="grid grid-cols-1 gap-4 lg:grid-cols-2">
              {DOCUMENT_TYPES.map((type) => (
                <Slot
                  key={type}
                  type={type}
                  stored={stored(type)}
                  local={local[type]}
                  canUpload={isHolder}
                  onChoose={(file) => void choose(type, file)}
                  onRetry={(failed) => {
                    const choice = (latest.current[type] ?? 0) + 1;
                    latest.current[type] = choice;
                    void send(type, failed.file, failed.sha256, failed.key, choice);
                  }}
                />
              ))}
            </ul>
          </>
        )}
      </TitlePanel>

      <TitlePanel id="run-check-heading" heading="Document check" privacy="off-chain">
        <p className="max-w-[70ch] text-muted">
          The check reads the four documents and compares them with each other and with the LC terms. Fixed
          rules decide the outcome, not the AI model. The report is signed, and you choose which bank sees it.
        </p>
        <div className="grid justify-items-start gap-2">
          <Button
            onClick={() => void run()}
            busy={starting}
            disabled={blocked !== null}
            aria-describedby={blocked ? "run-check-blocked" : undefined}
          >
            Run check
          </Button>
          {blocked ? (
            <p id="run-check-blocked" className="text-sm text-muted">
              {blocked}
            </p>
          ) : null}
        </div>
        {failure ? (
          <Notice tone="refused" role="alert" className="grid gap-1">
            <p>
              <strong className="font-semibold">The check was not started.</strong> {failure.message}
            </p>
            {failure.detail ? <p className="text-sm">{failure.detail}</p> : null}
          </Notice>
        ) : null}
      </TitlePanel>

      <CheckHistory titleId={title.id} />
      {config.standIn && isHolder ? <Samples titleId={title.id} /> : null}
    </>
  );
}

function Slot({
  type,
  stored,
  local,
  canUpload,
  onChoose,
  onRetry,
}: {
  type: DocumentType;
  stored: TradeDocument | undefined;
  local: Local | undefined;
  canUpload: boolean;
  onChoose: (file: File | undefined) => void;
  onRetry: (failed: Extract<Local, { state: "failed" }>) => void;
}) {
  const [over, setOver] = useState(false);
  const id = `document-${type}`;
  const noun = DOCUMENT_NOUN[type];
  const working = local?.state === "reading" || local?.state === "uploading";
  const problem =
    local?.state === "refused" || local?.state === "failed" || local?.state === "mismatch"
      ? local
      : undefined;

  function drop(event: DragEvent) {
    event.preventDefault();
    setOver(false);
    if (canUpload && !working) onChoose(event.dataTransfer.files[0]);
  }

  return (
    <li
      aria-labelledby={`${id}-name`}
      onDragOver={(event) => {
        if (!canUpload) return;
        event.preventDefault();
        setOver(true);
      }}
      onDragLeave={() => setOver(false)}
      onDrop={drop}
      className={cn(
        // One column that may shrink: a file input is wider than a phone leaves room for.
        "grid min-w-0 grid-cols-1 content-start gap-3 rounded-control border border-line p-5",
        over && "border-accent bg-accent/5",
      )}
    >
      <h3 id={`${id}-name`} className="font-semibold text-ink">
        {DOCUMENT_LABEL[type]}
      </h3>

      {stored ? (
        <dl className="grid grid-cols-1 gap-x-4 gap-y-1 text-[0.9375rem] sm:grid-cols-[6.5rem_minmax(0,1fr)]">
          <dt className="text-muted">File</dt>
          <dd className="break-all">{stored.fileName}</dd>
          <dt className="text-muted">Size</dt>
          <dd>{formatBytes(stored.sizeBytes)}</dd>
          <dt className="text-muted">SHA-256</dt>
          <dd>
            <Hex>{stored.sha256}</Hex>
          </dd>
          <dt className="text-muted">Uploaded</dt>
          <dd>
            <time dateTime={stored.uploadedAt}>{formatDateTime(stored.uploadedAt)}</time>
          </dd>
        </dl>
      ) : (
        <p className="text-muted">Not uploaded yet.</p>
      )}

      {canUpload ? (
        <div className="grid grid-cols-1 gap-1.5">
          <label htmlFor={id} className="block text-sm font-medium text-ink">
            {stored ? `Replace the ${noun}` : `Upload the ${noun}`}
          </label>
          <input
            id={id}
            type="file"
            accept="application/pdf,.pdf"
            disabled={working}
            aria-invalid={problem ? true : undefined}
            aria-describedby={`${id}-status`}
            onChange={(event) => {
              onChoose(event.target.files?.[0]);
              // Cleared, so choosing the same file again is still a change.
              event.target.value = "";
            }}
            className={cn(
              "w-full min-w-0 cursor-pointer rounded-control border border-dashed border-line p-3 text-sm text-muted",
              "file:mr-3 file:h-10 file:cursor-pointer file:rounded-full file:border file:border-solid file:border-line file:bg-surface file:px-4 file:text-sm file:font-medium file:text-ink",
              "aria-invalid:border-danger disabled:cursor-not-allowed disabled:opacity-60",
            )}
          />
          <p className="text-sm text-muted">Choose a PDF, or drop one on this box.</p>
        </div>
      ) : null}

      <div id={`${id}-status`} role="status" className="grid gap-2 empty:hidden">
        {local?.state === "reading" ? <p className="text-sm text-muted">Reading {local.fileName}…</p> : null}
        {local?.state === "uploading" ? (
          <p className="text-sm text-muted">Uploading {local.fileName}…</p>
        ) : null}
        {local?.state === "refused" ? <p className="text-sm text-danger">{local.message}</p> : null}
        {local?.state === "failed" ? (
          <div className="grid justify-items-start gap-2">
            <p className="text-sm text-danger">
              {local.file.name} was not uploaded. {local.message}
            </p>
            <Button variant="secondary" size="sm" onClick={() => onRetry(local)}>
              Retry <span className="sr-only">the upload of the {noun}</span>
            </Button>
          </div>
        ) : null}
        {local?.state === "mismatch" ? (
          <div className="grid gap-1 text-sm text-danger">
            <p>
              <strong className="font-semibold">The platform stored a different file.</strong> The SHA-256
              worked out in your browser for {local.fileName} is not the one the platform reports. Upload the{" "}
              {noun} again. No check can be run until it matches.
            </p>
            <p>
              Your file: <Hex className="text-danger">{local.local}</Hex>
            </p>
            <p>
              Stored: <Hex className="text-danger">{local.stored}</Hex>
            </p>
          </div>
        ) : null}
      </div>
    </li>
  );
}

const SAMPLES: { name: string; label: string }[] = [
  { name: "invoice", label: "Commercial invoice" },
  { name: "packing-list", label: "Packing list" },
  { name: "bill-of-lading", label: "Bill of lading" },
  { name: "lc-terms", label: "LC terms" },
  { name: "invoice-over-amount", label: "Invoice above the LC amount" },
  { name: "invoice-with-instruction", label: "Invoice with an instruction to the reader" },
  { name: "bill-of-lading-scanned", label: "Bill of lading without a text layer" },
];

/**
 * Fictional documents made for this title, offered only while the platform API is not connected.
 * TODO(#41): remove with the stand-in API; the real fixtures come from the worker.
 */
function Samples({ titleId }: { titleId: string }) {
  return (
    <TitlePanel id="samples-heading" heading="Sample documents">
      <p className="max-w-[70ch] text-muted">
        The platform API is not connected, so a stand-in runs the check. It reads only these fictional PDFs,
        made for this bill. The first four are a consistent set. The last three each show one thing the check
        catches.
      </p>
      <ul className="grid gap-1.5">
        {SAMPLES.map((sample) => (
          <li key={sample.name}>
            <a
              href={`${config.apiUrl}/v1/demo/sample-documents/${titleId}/${sample.name}.pdf`}
              download={`${sample.name}.pdf`}
              className={linkClass}
            >
              {sample.label} <span className="sr-only">(PDF)</span>
            </a>
          </li>
        ))}
      </ul>
    </TitlePanel>
  );
}
