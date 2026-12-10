/*
 * The generated blocks of the README's "Demo on the test networks" section (#53): what is
 * deployed, and the transactions of the final demo run.
 */
import type { Deployment } from "@clearshade/cardano";
import { z } from "zod";

import { EXPLORER } from "./contracts.js";
import { cell, table } from "./markers.js";

const code = (text: string) => `\`${text}\``;

/* Deployed contracts */

/** The contract address in the Midnight deployment file, whichever of the usual names it has. */
function midnightAddress(json: unknown): string | null {
  const record = z.record(z.string(), z.unknown()).safeParse(json);
  if (!record.success) return null;
  for (const key of ["contractAddress", "address"]) {
    const value = record.data[key];
    if (typeof value === "string" && value !== "") return value;
  }
  return null;
}

/**
 * One row per contract of the demo, on both chains. The values come from the deployment files
 * only; a contract without an entry there is "Not deployed yet".
 */
export function renderDeployedContracts(
  deployment: Deployment,
  midnight: unknown,
  files: { cardano: string; midnight: string },
): string {
  // A link only where a person can follow it: the local devnet has no public explorer.
  const linked = deployment.network === "preprod";
  const address = (value: string) =>
    linked ? `[${code(value)}](${EXPLORER}/address/${value})` : code(value);
  const chain = linked ? "Cardano Preprod" : `Cardano (${deployment.network})`;
  const notYet = "Not deployed yet";
  const { registry, deposit, title } = deployment;

  const rows = [
    [
      "Member registry",
      chain,
      registry ? code(registry.policyId) : notYet,
      registry ? address(registry.address) : "—",
    ],
    [
      "Title",
      chain,
      title
        ? typeof title.scriptHash === "string"
          ? code(title.scriptHash)
          : `see ${code(files.cardano)}`
        : notYet,
      title && typeof title.address === "string" ? address(title.address) : "—",
    ],
    [
      "Test deposit token (tUSD-D)",
      chain,
      deposit ? code(deposit.policyId) : notYet,
      deposit ? "None: it is a minting policy only" : "—",
    ],
  ];
  const found = midnightAddress(midnight);
  rows.push([
    "Financing registry",
    "Midnight Preview",
    "—",
    midnight === null ? notYet : found === null ? `see ${code(files.midnight)}` : code(found),
  ]);
  return table(["Contract", "Network", "Policy ID (also the script hash)", "Address"], rows);
}

/* The final demo run */

const CARDANO_TX = /^[0-9a-f]{64}$/;
// Midnight prints a transaction's hash (32 bytes) or its longer identifier, both in lower-case hex.
const MIDNIGHT_TX = /^[0-9a-f]{64,}$/;

const StepSchema = z
  .strictObject({
    /** What happened, in a few words: "Issue", "Pledge", "Transfer of the pledged title". */
    step: z.string().trim().min(1),
    chain: z.enum(["cardano", "midnight"]),
    /** The transaction, when the step made one. */
    tx: z.string().optional(),
    /** The node's or the contract's error text, when the step was refused, as the demo intends. */
    refused: z.string().trim().min(1).optional(),
    /** Why the step has no transaction, when it needs none: a read, for example. */
    none: z.string().trim().min(1).optional(),
  })
  .superRefine((step, context) => {
    const given = [step.tx, step.refused, step.none].filter((value) => value !== undefined).length;
    if (given !== 1)
      context.addIssue({
        code: "custom",
        message: `The step "${step.step}" needs exactly one of "tx", "refused" and "none".`,
      });
    if (step.tx !== undefined && !(step.chain === "cardano" ? CARDANO_TX : MIDNIGHT_TX).test(step.tx))
      context.addIssue({
        code: "custom",
        message: `The step "${step.step}" has a "tx" that is not a ${step.chain} transaction hash in lower-case hex.`,
      });
  });

export const DemoRunSchema = z.strictObject({
  /** The day of the run, as YYYY-MM-DD. */
  date: z.iso.date(),
  /** The git tag of the validators the run used. */
  validators: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/),
  steps: z.array(StepSchema).min(1),
});
export type DemoRun = z.infer<typeof DemoRunSchema>;

const CHAIN = { cardano: "Cardano Preprod", midnight: "Midnight Preview" } as const;

/**
 * The transactions of the final run, in order, each with its explorer link. A refused step shows
 * the error text in place of a hash, and a step without a transaction says why it has none.
 */
export function renderDemoRun(json: unknown, file: string): string {
  if (json === null)
    return `The final run has not happened yet. This table is filled from ${code(file)} once it has.`;
  const parsed = DemoRunSchema.safeParse(json);
  if (!parsed.success)
    // One line per fault, so the person who filled the file in can see what to change.
    throw new Error(
      [
        `${file} is not in the expected form:`,
        ...parsed.error.issues.map((issue) => `- ${issue.path.join(".") || "the file"}: ${issue.message}`),
      ].join("\n"),
    );
  const run = parsed.data;
  // Inside a code span a back quote would end the span early.
  const quoted = (text: string) => code(cell(text).replaceAll("`", "'"));
  const rows = run.steps.map((step, index) => {
    let result: string;
    if (step.tx !== undefined)
      result =
        step.chain === "cardano"
          ? `[${code(step.tx)}](${EXPLORER}/transaction/${step.tx})`
          : // The path of a transaction on the Midnight explorer is not confirmed, so no link.
            code(step.tx);
    else if (step.refused !== undefined)
      result = `Refused, so there is no transaction: ${quoted(step.refused)}`;
    else result = `No transaction: ${cell(step.none ?? "")}`;
    return [String(index + 1), cell(step.step), CHAIN[step.chain], result];
  });
  return [
    `From ${code(file)}: the run of ${run.date}, on the validators tagged ${code(run.validators)}.`,
    table(["#", "Step", "Network", "Transaction"], rows),
  ].join("\n\n");
}
