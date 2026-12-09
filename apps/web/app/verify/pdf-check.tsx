"use client";

import { Badge, Button, cn, Field, Input, Notice } from "@clearshade/ui";
import { useRef, useState, type DragEvent, type FormEvent } from "react";

import { checkPdf, normaliseDocSalt, PdfCheckError, type PdfCheckFailure } from "@/lib/verify/pdf-check";

import { Hex, Note } from "./chain-parts";

export const INVALID_DOC_SALT = "A document salt is 64 hexadecimal characters";
export const INVALID_LINK_SALT = "The document salt in this link is not valid. Paste it from the bill.";

type Outcome =
  | { kind: "idle" }
  | { kind: "no-file" }
  | { kind: "hashing"; name: string }
  | { kind: "checked"; name: string; matches: boolean; sha256: string }
  | { kind: "failed"; name: string; reason: PdfCheckFailure | "unreadable" };

const FAILURE: Record<PdfCheckFailure | "unreadable", string> = {
  "not-pdf": "This file is not a PDF.",
  "too-large": "This file is larger than 25 MB.",
  empty: "This file is empty.",
  unreadable: "This file could not be read.",
};

/**
 * Checks a PDF against the title's on-chain document commitment. The file is hashed in this
 * browser tab: it is never uploaded, and no request is made while it is checked.
 */
export function PdfCheck({
  docCommitment,
  initialSalt = null,
  saltInvalid = false,
}: {
  /** From the title's datum on Cardano. */
  docCommitment: string;
  /** The salt from a bill's QR link, already checked for form. */
  initialSalt?: string | null;
  /** The link carried a salt that is not well formed; it was ignored. */
  saltInvalid?: boolean;
}) {
  const [salt, setSalt] = useState(initialSalt ?? "");
  const [saltError, setSaltError] = useState<string | undefined>(saltInvalid ? INVALID_LINK_SALT : undefined);
  const [file, setFile] = useState<File | null>(null);
  const [outcome, setOutcome] = useState<Outcome>({ kind: "idle" });
  const [dragging, setDragging] = useState(false);
  // Only the newest check may report: an earlier, slower one is dropped.
  const latest = useRef(0);

  async function check(chosen: File | null, typedSalt: string) {
    const run = ++latest.current;
    const cleanSalt = normaliseDocSalt(typedSalt);
    if (!cleanSalt) {
      setSaltError(INVALID_DOC_SALT);
      setOutcome({ kind: "idle" });
      return;
    }
    if (!chosen) {
      setOutcome({ kind: "no-file" });
      return;
    }
    const name = chosen.name;
    setOutcome({ kind: "hashing", name });
    try {
      const result = await checkPdf(chosen, cleanSalt, docCommitment);
      if (run === latest.current) setOutcome({ kind: "checked", name, ...result });
    } catch (error) {
      if (run !== latest.current) return;
      setOutcome({
        kind: "failed",
        name,
        reason: error instanceof PdfCheckError ? error.reason : "unreadable",
      });
    }
  }

  function choose(chosen: File | null) {
    setFile(chosen);
    if (chosen) void check(chosen, salt);
    else setOutcome({ kind: "idle" });
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void check(file, salt);
  }

  function drop(event: DragEvent<HTMLDivElement>) {
    event.preventDefault();
    setDragging(false);
    const dropped = event.dataTransfer.files[0];
    if (dropped) choose(dropped);
  }

  return (
    <section
      aria-labelledby="pdf-check-heading"
      className="panel grid grid-cols-[minmax(0,1fr)] gap-5 p-6 sm:p-8"
    >
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <h2 id="pdf-check-heading" className="type-title text-2xl">
          Check a document
        </h2>
        <Badge tone="offchain">Checked in your browser</Badge>
      </div>
      <p className="max-w-[64ch] text-muted">
        See whether a PDF is the bill of lading the carrier issued this title for. Checked in your browser.
        The file is never uploaded.
      </p>

      <form onSubmit={submit} noValidate className="grid max-w-[52rem] grid-cols-[minmax(0,1fr)] gap-5">
        <Field
          id="doc-salt"
          label="Document salt"
          error={saltError}
          hint="64 hexadecimal characters. It comes with the bill's QR code and is filled in when you scan it. It is not the bill number."
        >
          <Input
            id="doc-salt"
            name="docSalt"
            value={salt}
            onChange={(event) => {
              setSalt(event.target.value);
              setSaltError(undefined);
              // A result belongs to the salt it was worked out with.
              latest.current += 1;
              setOutcome({ kind: "idle" });
            }}
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            aria-invalid={saltError ? true : undefined}
            aria-describedby={saltError ? "doc-salt-error" : "doc-salt-hint"}
            className="type-figures"
          />
        </Field>

        <div
          onDragOver={(event) => {
            event.preventDefault();
            setDragging(true);
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={drop}
          className={cn(
            "grid grid-cols-[minmax(0,1fr)] justify-items-start gap-2 rounded-control border border-dashed border-line p-5 transition-colors",
            dragging && "border-brand bg-wash",
          )}
        >
          <label htmlFor="pdf-file" className="text-sm font-medium text-ink">
            Bill of lading PDF
          </label>
          <input
            id="pdf-file"
            name="pdf"
            type="file"
            accept="application/pdf,.pdf"
            aria-describedby="pdf-file-hint"
            onChange={(event) => choose(event.target.files?.[0] ?? null)}
            className="max-w-full cursor-pointer rounded-sm text-sm text-muted file:mr-3 file:h-10 file:cursor-pointer file:rounded-full file:border file:border-solid file:border-line file:bg-surface file:px-4 file:text-sm file:font-medium file:text-ink"
          />
          <p id="pdf-file-hint" className="text-sm text-muted">
            Choose the file, or drop it here. Up to 25 MB.
          </p>
        </div>

        <div>
          <Button type="submit" variant="secondary" busy={outcome.kind === "hashing"}>
            Check document
          </Button>
        </div>
      </form>

      <div role="status" className="grid max-w-[52rem] grid-cols-[minmax(0,1fr)] gap-3 empty:hidden">
        {outcome.kind === "no-file" ? <Notice>Choose a PDF to check.</Notice> : null}
        {outcome.kind === "hashing" ? <Notice>Checking {outcome.name} in your browser.</Notice> : null}
        {outcome.kind === "failed" ? (
          <Notice tone="refused">
            <strong className="font-semibold">{FAILURE[outcome.reason]}</strong> {outcome.name} was not
            checked.
          </Notice>
        ) : null}
        {outcome.kind === "checked" ? (
          <>
            {outcome.matches ? (
              <Notice tone="ok">
                <strong className="font-semibold">Matches the document the carrier issued.</strong>{" "}
                {outcome.name} is the PDF this title was issued for.
              </Notice>
            ) : (
              <Notice tone="refused">
                <strong className="font-semibold">Does not match.</strong> {outcome.name} is not the PDF this
                title was issued for, or the salt belongs to another title.
              </Notice>
            )}
            <div className="grid justify-items-start gap-1">
              <span className="text-sm text-muted">SHA-256 of the file</span>
              <Hex>{outcome.sha256}</Hex>
            </div>
            <Note>
              A match proves the PDF is the one the carrier committed to when it issued the title. It does not
              prove that the goods or the trade are genuine.
            </Note>
          </>
        ) : null}
      </div>
    </section>
  );
}
