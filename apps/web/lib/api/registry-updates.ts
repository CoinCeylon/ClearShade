import { z } from "zod";

import type { DatumFile } from "../admin/registry-draft";

import { api, post } from "./client";
import { TX_STATUSES } from "./transactions";

/*
 * A change to the consortium registry, built by the platform and signed by admins (issue #57).
 * Admin role only; the API answers 403 to anyone else.
 *
 * TODO(#32, #15): none of these calls is in DESIGN §8.2. The shapes below are proposed on issue
 * #57 and answered by the stand-in. Confirm them against the OpenAPI when the platform has them.
 *
 *   POST /v1/admin/registry-updates         build the `Update` transaction; the fee sponsor pays
 *   GET  /v1/admin/registry-updates         the updates prepared so far, newest first
 *   GET  /v1/admin/registry-updates/{id}    one update, with the signatures collected
 *   POST /v1/transactions/{id}/witnesses    an admin's witness (DESIGN §8.2), see `offers.ts`
 *
 * The admins that will sign are chosen when the transaction is built: Cardano counts a signature
 * toward the threshold only from a key the transaction names as a required signer, and then needs
 * a signature from every key it names.
 */

const keyHash = z.string().regex(/^[0-9a-f]{56}$/);
const hash32 = z.string().regex(/^[0-9a-f]{64}$/);
const input = z.object({ txHash: hash32, index: z.number().int().min(0) });

export const RegistryUpdateSchema = z.object({
  id: z.string().min(1).max(64),
  createdAt: z.iso.datetime(),
  /** Who prepared it: a name the platform keeps. */
  createdBy: z.string().min(1).max(200).optional(),
  /** The platform's ID of the transaction, for `GET /v1/transactions/{id}` and the witnesses. */
  transactionId: z.string().min(1).max(64),
  status: z.enum(TX_STATUSES),
  /** The transaction, unsigned: CBOR in hexadecimal. The browser reads it before anyone signs. */
  unsignedTx: z
    .string()
    .regex(/^(?:[0-9a-f]{2})+$/)
    .max(64_000),
  validTo: z.iso.datetime(),
  /** The registry output the transaction spends. */
  basedOn: input,
  /** The admin keys the transaction names as signers. */
  signers: z.array(keyHash).min(1).max(50),
  /** Whose witnesses the platform has accepted. */
  signatures: z.array(z.object({ keyHash, signedAt: z.iso.datetime() })),
});
export type RegistryUpdate = z.infer<typeof RegistryUpdateSchema>;

export async function listRegistryUpdates(signal?: AbortSignal): Promise<RegistryUpdate[]> {
  const answer = await api<unknown>("/v1/admin/registry-updates", signal ? { signal } : {});
  return z.object({ items: z.array(RegistryUpdateSchema) }).parse(answer).items;
}

export async function getRegistryUpdate(id: string, signal?: AbortSignal): Promise<RegistryUpdate> {
  return RegistryUpdateSchema.parse(
    await api<unknown>(`/v1/admin/registry-updates/${encodeURIComponent(id)}`, signal ? { signal } : {}),
  );
}

export type RegistryUpdateRequest = {
  /** The new registry, in the form `pnpm registry:update --datum` reads. */
  datum: DatumFile;
  /** The registry output the draft was made from. The platform refuses if the registry has moved on. */
  basedOn: { txHash: string; index: number };
  /** The current admins that will sign: at least the current threshold. */
  signers: string[];
};

export async function buildRegistryUpdate(
  request: RegistryUpdateRequest,
  idempotencyKey: string,
): Promise<RegistryUpdate> {
  return RegistryUpdateSchema.parse(
    await post<unknown>("/v1/admin/registry-updates", request, { idempotencyKey }),
  );
}

/**
 * STAND-IN ONLY. A made-up witness for one of the stand-in's made-up admin keys, so that the
 * signing screens can be tried without a key. No such call exists on the platform, and the page
 * offers it only while no API is configured.
 */
export async function practiceWitness(updateId: string, admin: string): Promise<string> {
  const answer = await api<unknown>(
    `/v1/demo/admin/practice-witness?update=${encodeURIComponent(updateId)}&keyHash=${encodeURIComponent(admin)}`,
  );
  return z.object({ witness: z.string().regex(/^(?:[0-9a-f]{2})+$/) }).parse(answer).witness;
}
