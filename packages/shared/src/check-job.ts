/**
 * The `ai-check` job, as the API that queues it and the worker that runs it both need to know it
 * (DESIGN §8.5; issue #41, steps 2 and 9).
 */
import { z } from "zod";

export const AI_CHECK_JOB = "ai-check";

/** What the job carries: the check's ID, and nothing of the documents. */
export const AiCheckJobData = z.strictObject({ checkId: z.uuid() });
export type AiCheckJobData = z.infer<typeof AiCheckJobData>;

/**
 * How the queue runs it: the job is tried again twice after a transient error (three attempts in all),
 * with a wait that doubles from 30 seconds. The worker asks the model once per attempt and the SDK's
 * own retries are off, so the model is asked at most three times for one document.
 */
export const AI_CHECK_RETRY = Object.freeze({ retryLimit: 2, retryDelaySeconds: 30, retryBackoff: true });

/** The upload limit of a trade document: 10 MiB. The worker checks it again before it parses a file. */
export const MAX_DOCUMENT_BYTES = 10 * 1024 * 1024;

/** The first bytes of every PDF: `%PDF-`. */
export const PDF_MAGIC = Object.freeze([0x25, 0x50, 0x44, 0x46, 0x2d] as const);

/** True if the bytes begin as a PDF does. This says nothing more about them. */
export function startsAsPdf(bytes: Uint8Array): boolean {
  return bytes.length >= PDF_MAGIC.length && PDF_MAGIC.every((byte, index) => bytes[index] === byte);
}
