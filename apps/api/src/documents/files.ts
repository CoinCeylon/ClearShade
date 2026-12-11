/*
 * Where the sealed files of uploaded trade documents are kept (#41, DESIGN §8.6).
 *
 * A file here is ciphertext and nothing else: it is sealed before it is written (`sealDocument` of
 * @clearshade/shared), and what is needed to open it is in its `documents` row, never beside it.
 * The name of a file is its document's ID, which the API makes: nothing a caller sends becomes part
 * of a path.
 */
import { mkdir, open, readFile, unlink } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** The store of sealed files, as the upload route and the check worker need it. */
export interface DocumentFiles {
  /** Writes a new file. Throws if one with this key exists: a stored document is never replaced. */
  write(storageKey: string, sealed: Uint8Array): Promise<void>;
  read(storageKey: string): Promise<Uint8Array>;
  /** Removes a file whose row could not be written. Missing is not an error. */
  remove(storageKey: string): Promise<void>;
}

/** A storage key is a document's ID: a UUID in lower case. */
export const STORAGE_KEY = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export class DocumentFilesError extends Error {
  override readonly name = "DocumentFilesError";
  constructor(readonly code: "bad-key" | "exists" | "missing") {
    super(`document files: ${code}`);
  }
}

/** The repository root, from src/documents and from dist/documents alike. */
const REPOSITORY_ROOT = fileURLToPath(new URL("../../../../", import.meta.url));

/** `DOCUMENT_STORE_DIR` as a folder: a relative value is taken from the repository root. */
export function documentStoreFolder(configured: string, root: string = REPOSITORY_ROOT): string {
  return isAbsolute(configured) ? resolve(configured) : resolve(root, configured);
}

/** Sealed files in a folder on this machine, two levels deep by the first characters of the key. */
export function directoryDocumentFiles(folder: string): DocumentFiles {
  const pathOf = (storageKey: string) => {
    if (!STORAGE_KEY.test(storageKey)) throw new DocumentFilesError("bad-key");
    return join(folder, storageKey.slice(0, 2), `${storageKey}.sealed`);
  };
  return {
    write: async (storageKey, sealed) => {
      const path = pathOf(storageKey);
      await mkdir(join(folder, storageKey.slice(0, 2)), { recursive: true, mode: 0o700 });
      let file;
      try {
        // "wx": fails if the file exists. Readable by this user only.
        file = await open(path, "wx", 0o600);
      } catch (error) {
        if ((error as { code?: string }).code === "EEXIST") throw new DocumentFilesError("exists");
        throw error;
      }
      try {
        await file.writeFile(sealed);
        await file.sync();
      } finally {
        await file.close();
      }
    },
    read: async (storageKey) => {
      try {
        return new Uint8Array(await readFile(pathOf(storageKey)));
      } catch (error) {
        if ((error as { code?: string }).code === "ENOENT") throw new DocumentFilesError("missing");
        throw error;
      }
    },
    remove: async (storageKey) => {
      try {
        await unlink(pathOf(storageKey));
      } catch (error) {
        if ((error as { code?: string }).code !== "ENOENT") throw error;
      }
    },
  };
}
