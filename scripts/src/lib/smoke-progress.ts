import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";

import { z } from "zod";

import { txLink } from "./chain.js";
import { NETWORKS, writeFileAtomic, type Network } from "./env.js";

/*
 * What a smoke run has done so far (`pnpm cardano:smoke`), kept in a file under the git-ignored
 * .data/ so that a run that stopped can be continued with --resume.
 *
 * The file holds a flow's name, its steps, their transaction hashes, the title ID and times, and
 * nothing else: the schema is strict, so a key, a mnemonic, a salt or a bill number has no place
 * to be written to. All of it is public on the chain.
 */

/** The flows a smoke run can walk, each on a title of its own. */
export const FLOWS = ["issue", "pledge", "sale", "bank-sale", "enforce", "surrender"] as const;
export type Flow = (typeof FLOWS)[number];

const TX_HASH = /^[0-9a-f]{64}$/;
const time = z.iso.datetime();

const StepRecordSchema = z.strictObject({
  /** The step's name within its flow: `Issue`, `Pledge`, `List (second)`. */
  step: z.string().regex(/^[A-Za-z][A-Za-z ()-]{0,39}$/),
  txHash: z.string().regex(TX_HASH),
  /** When the transaction's validity range ends: after this it can no longer get into a block. */
  validUntil: time,
  /** When the step was handed to the node. Written before it is sent. */
  submittedAt: time,
  /** When the step was seen in a block, or null while that is not known. */
  confirmedAt: time.nullable(),
});
export type StepRecord = z.infer<typeof StepRecordSchema>;

const RunRecordSchema = z.strictObject({
  flow: z.enum(FLOWS),
  /** The title this run issued: the token's asset name. Null until Issue is built. */
  titleId: z.string().regex(TX_HASH).nullable(),
  startedAt: time,
  /** When the last step was confirmed, or null while the flow is unfinished. */
  finishedAt: time.nullable(),
  steps: z.array(StepRecordSchema),
});
export type RunRecord = z.infer<typeof RunRecordSchema>;

export const ProgressSchema = z.strictObject({
  network: z.enum(NETWORKS),
  runs: z.array(RunRecordSchema),
});
export type Progress = z.infer<typeof ProgressSchema>;

/** Where progress is kept. The smoke run writes after every change, so a stop loses nothing. */
export type ProgressStore = {
  /** What is recorded, or null when nothing is. Throws on a file in another shape. */
  read(): Progress | null;
  write(progress: Progress): void;
};

/** Progress in a file. The folder is made when the first record is written. */
export function progressFile(path: string): ProgressStore {
  return {
    read: () => {
      if (!existsSync(path)) return null;
      const parsed = ProgressSchema.safeParse(JSON.parse(readFileSync(path, "utf8")));
      if (!parsed.success)
        throw new Error(`${path} is not a smoke-run progress file; move it away and start again`);
      return parsed.data;
    },
    write: (progress) => {
      mkdirSync(dirname(path), { recursive: true });
      // Parsing again here is what keeps anything the schema does not name out of the file.
      writeFileAtomic(path, `${JSON.stringify(ProgressSchema.parse(progress), null, 2)}\n`);
    },
  };
}

/** The runs as a Markdown table, one row for each step that has a transaction. */
export function progressTable(network: Network, runs: readonly RunRecord[]): string {
  const rows = runs.flatMap((run) =>
    run.steps.map(
      (step) =>
        `| ${run.flow} | ${step.step} | \`${step.txHash}\` | ${
          network === "preprod" ? txLink(network, step.txHash) : "local devnet"
        } |`,
    ),
  );
  return ["| Flow | Step | Transaction | Explorer |", "| --- | --- | --- | --- |", ...rows].join("\n");
}
