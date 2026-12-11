/**
 * How a stored trade document is sealed (issue #41): AES-256-GCM, with the data it belongs to bound in
 * as additional data. The API seals a file when it is uploaded and the check worker opens it; both use
 * these functions, so that there is one description of the format.
 *
 * No key is made, kept or read here: the caller passes the 32 bytes it got from its own configuration.
 * The cipher is the platform's own (Web Crypto), in Node and in a browser alike.
 *
 *   file on disk     the ciphertext, and nothing else
 *   `encryption`     algorithm, IV, authentication tag and key version (`SealMetadata`). Never a key
 *   additional data  what the bytes are sealed for: not stored, the reader must give the same
 *
 * A sealed file that is moved to another document's place, or whose row is changed, does not open.
 */
import { z } from "zod";

import { utf8 } from "./bytes.js";
import { DocumentType } from "./schemas/check-report.js";

export const SEAL_ALGORITHM = "AES-256-GCM";
export const SEAL_KEY_BYTES = 32;
export const SEAL_IV_BYTES = 12;
export const SEAL_TAG_BYTES = 16;

/** The seal could not be made or opened. The message never says more than which step failed. */
export class SealError extends Error {
  override readonly name = "SealError";
  constructor(readonly code: "bad-key" | "bad-iv" | "bad-box" | "cannot-open") {
    super(`seal: ${code}`);
  }
}

export type SealedBytes = { ciphertext: Uint8Array; iv: Uint8Array; tag: Uint8Array };

function checkKey(key: Uint8Array): void {
  if (key.length !== SEAL_KEY_BYTES) throw new SealError("bad-key");
}

async function importKey(key: Uint8Array, usage: "encrypt" | "decrypt"): Promise<CryptoKey> {
  // A copy: the caller may clear its buffer, and Web Crypto must not see a view of a larger one.
  return crypto.subtle.importKey("raw", Uint8Array.from(key), "AES-GCM", false, [usage]);
}

/**
 * Seals `plaintext` under `key`. `iv` is 12 bytes that were never used with this key before: the caller
 * takes them from its random source. `aad` is authenticated and not stored.
 */
export async function sealBytes(
  key: Uint8Array,
  plaintext: Uint8Array,
  aad: Uint8Array,
  iv: Uint8Array,
): Promise<SealedBytes> {
  checkKey(key);
  if (iv.length !== SEAL_IV_BYTES) throw new SealError("bad-iv");
  const sealed = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: Uint8Array.from(iv), additionalData: Uint8Array.from(aad), tagLength: 128 },
      await importKey(key, "encrypt"),
      Uint8Array.from(plaintext),
    ),
  );
  // Web Crypto gives the ciphertext with the tag after it.
  const cut = sealed.length - SEAL_TAG_BYTES;
  return { ciphertext: sealed.slice(0, cut), iv: Uint8Array.from(iv), tag: sealed.slice(cut) };
}

/**
 * Opens what `sealBytes` made. Throws `SealError("cannot-open")` if the key, the additional data or any
 * byte of the box is not what was sealed.
 */
export async function openBytes(key: Uint8Array, box: SealedBytes, aad: Uint8Array): Promise<Uint8Array> {
  checkKey(key);
  if (box.iv.length !== SEAL_IV_BYTES || box.tag.length !== SEAL_TAG_BYTES) throw new SealError("bad-box");
  const joined = new Uint8Array(box.ciphertext.length + SEAL_TAG_BYTES);
  joined.set(box.ciphertext, 0);
  joined.set(box.tag, box.ciphertext.length);
  const opening = await importKey(key, "decrypt");
  try {
    return new Uint8Array(
      await crypto.subtle.decrypt(
        {
          name: "AES-GCM",
          iv: Uint8Array.from(box.iv),
          additionalData: Uint8Array.from(aad),
          tagLength: 128,
        },
        opening,
        joined,
      ),
    );
  } catch {
    throw new SealError("cannot-open");
  }
}

const base64Of = (bytes: number) =>
  z
    .string()
    .regex(/^[A-Za-z0-9+/]*={0,2}$/)
    .refine((text) => fromBase64(text).length === bytes, `expected ${bytes} bytes in base64`);

/** Bytes as standard base64. */
export function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

/** The bytes of standard base64 text. Text that is not base64 gives no bytes. */
export function fromBase64(text: string): Uint8Array {
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(text) || text.length % 4 !== 0) return new Uint8Array(0);
  const binary = atob(text);
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

/** What `documents.encryption` holds: how the file was sealed. Never a key. */
export const SealMetadata = z.strictObject({
  algorithm: z.literal(SEAL_ALGORITHM),
  iv: base64Of(SEAL_IV_BYTES),
  tag: base64Of(SEAL_TAG_BYTES),
  /** Which key sealed it (`DOCUMENT_ENCRYPTION_KEY_VERSION`). */
  keyVersion: z.number().int().min(1),
});
export type SealMetadata = z.infer<typeof SealMetadata>;

/** What a stored document is, as far as its seal goes: every part is in its `documents` row. */
export const StoredDocumentIdentity = z.strictObject({
  documentId: z.uuid(),
  titleId: z.string().regex(/^[0-9a-f]{64}$/),
  type: DocumentType,
  /** SHA-256 of the file as it was uploaded. */
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
});
export type StoredDocumentIdentity = z.infer<typeof StoredDocumentIdentity>;

/** The additional data a document's file is sealed with. */
export function documentAad(identity: StoredDocumentIdentity): Uint8Array {
  const { documentId, titleId, type, sha256 } = StoredDocumentIdentity.parse(identity);
  return utf8(`clearshade-document:v1:${documentId}:${titleId}:${type}:${sha256}`);
}

/** Seals an uploaded document for its row. `iv` as for `sealBytes`. */
export async function sealDocument(
  key: { bytes: Uint8Array; version: number },
  identity: StoredDocumentIdentity,
  plaintext: Uint8Array,
  iv: Uint8Array,
): Promise<{ ciphertext: Uint8Array; encryption: SealMetadata }> {
  const box = await sealBytes(key.bytes, plaintext, documentAad(identity), iv);
  return {
    ciphertext: box.ciphertext,
    encryption: SealMetadata.parse({
      algorithm: SEAL_ALGORITHM,
      iv: toBase64(box.iv),
      tag: toBase64(box.tag),
      keyVersion: key.version,
    }),
  };
}

/**
 * Opens a stored document. `encryption` is what the row holds, checked here. Throws `SealError` if it
 * is not that, if it names another key version, or if the file does not open for this row.
 */
export async function openDocument(
  key: { bytes: Uint8Array; version: number },
  identity: StoredDocumentIdentity,
  ciphertext: Uint8Array,
  encryption: unknown,
): Promise<Uint8Array> {
  const metadata = SealMetadata.safeParse(encryption);
  if (!metadata.success) throw new SealError("bad-box");
  if (metadata.data.keyVersion !== key.version) throw new SealError("cannot-open");
  return openBytes(
    key.bytes,
    { ciphertext, iv: fromBase64(metadata.data.iv), tag: fromBase64(metadata.data.tag) },
    documentAad(identity),
  );
}
