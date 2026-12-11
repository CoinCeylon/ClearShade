/**
 * The check worker's settings for stored documents (issue #41): the key that opens them, and the folder
 * they are in. Both are the API's own settings, read here under the same names, so that the two mean
 * the same key and the same folder.
 *
 * The key is never printed, logged or put in an error: every message names the setting, never its value.
 */
import { readFile } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import type { SealedFiles } from "./document-source.js";
import type { SealingKey } from "./sealed-cache.js";

export const DOCUMENT_KEY_ENV = "DOCUMENT_ENCRYPTION_KEY";
export const DOCUMENT_KEY_VERSION_ENV = "DOCUMENT_ENCRYPTION_KEY_VERSION";
export const DOCUMENT_STORE_ENV = "DOCUMENT_STORE_DIR";
export const DEFAULT_DOCUMENT_STORE = ".data/documents";

export class DocumentStorageConfigError extends Error {
  override readonly name = "DocumentStorageConfigError";
}

type Env = Readonly<Record<string, string | undefined>>;

/**
 * The document key: exactly 32 bytes in base64 or base64url, and its version, a whole number from 1
 * (1 when not set). Throws if the key is missing or is not that.
 */
export function documentKeyFromEnv(env: Env): SealingKey {
  const text = env[DOCUMENT_KEY_ENV]?.trim() ?? "";
  if (text === "") throw new DocumentStorageConfigError(`${DOCUMENT_KEY_ENV} is not set`);
  const bytes = /^[A-Za-z0-9+/_-]+={0,2}$/.test(text)
    ? Buffer.from(text, text.includes("-") || text.includes("_") ? "base64url" : "base64")
    : Buffer.alloc(0);
  if (bytes.length !== 32)
    throw new DocumentStorageConfigError(`${DOCUMENT_KEY_ENV} must be exactly 32 bytes in base64`);
  const versionText = env[DOCUMENT_KEY_VERSION_ENV]?.trim() || "1";
  const version = /^[1-9][0-9]{0,6}$/.test(versionText) ? Number(versionText) : Number.NaN;
  if (!Number.isSafeInteger(version) || version > 1_000_000)
    throw new DocumentStorageConfigError(`${DOCUMENT_KEY_VERSION_ENV} must be a whole number from 1`);
  return { bytes: Uint8Array.from(bytes), version };
}

/** The repository root, from src/checks/pg and from dist/checks/pg alike. */
const REPOSITORY_ROOT = fileURLToPath(new URL("../../../../../", import.meta.url));

/** `DOCUMENT_STORE_DIR` as a folder. A relative value is taken from the repository root, as the API does. */
export function documentStoreFolderFromEnv(env: Env, root: string = REPOSITORY_ROOT): string {
  const configured = env[DOCUMENT_STORE_ENV]?.trim() || DEFAULT_DOCUMENT_STORE;
  return isAbsolute(configured) ? resolve(configured) : resolve(root, configured);
}

const STORAGE_KEY = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * The sealed files in the API's folder, read only. The layout is the API's
 * (apps/api/src/documents/files.ts): `<folder>/<first two characters of the key>/<key>.sealed`.
 * A key that is not a document ID is refused before any path is made from it.
 */
export function sealedFilesIn(folder: string): SealedFiles {
  return {
    read: async (storageKey) => {
      if (!STORAGE_KEY.test(storageKey)) throw new DocumentStorageConfigError("not a storage key");
      return new Uint8Array(await readFile(join(folder, storageKey.slice(0, 2), `${storageKey}.sealed`)));
    },
  };
}
