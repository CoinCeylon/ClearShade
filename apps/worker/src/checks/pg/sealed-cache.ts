/**
 * The two caches of the check in PostgreSQL: the model's answers (`ai_extraction_cache`, issue #41) and
 * painted pages (`ai_page_cache`, issue #60).
 *
 * Both hold text of trade documents, so both are kept as the documents are: every entry is sealed with
 * AES-256-GCM under the document key, and bound to the key it is stored under, so that an entry copied
 * to another file's place does not open.
 *
 * For painted pages the seal is also what makes the cache safe to believe. A cached page that says
 * hidden text is visible would undo the check of #60. Only this worker's database role may write the
 * table; and a row written by anyone who does not hold the document key does not open here, and the
 * page is painted again. An entry that does not open, or is not what it should be, is a miss: never an
 * error, and never believed.
 */
import { openBytes, sealBytes, SEAL_IV_BYTES, SEAL_TAG_BYTES, utf8 } from "@clearshade/shared";

import {
  cacheKeyText,
  type CachedAnswer,
  type ExtractionCache,
  type ExtractionCacheKey,
} from "../extraction-cache.js";
import type { PageCacheKey, PageVisibilityCache } from "../page-cache.js";
import type { PageVisibility } from "../visibility.js";
import type { SqlClient } from "./sql.js";

/** The document key (`DOCUMENT_ENCRYPTION_KEY`) and which one it is. */
export type SealingKey = { bytes: Uint8Array; version: number };
/** Where the IV of a new entry comes from: the system's random source, or a fixed one in a test. */
export type RandomBytes = (size: number) => Uint8Array;

const HEAD = SEAL_IV_BYTES + SEAL_TAG_BYTES;

/** JSON under the key: IV, then tag, then ciphertext. `purpose` is what the entry is, with its key. */
async function seal(key: SealingKey, random: RandomBytes, purpose: string, value: unknown): Promise<Buffer> {
  const iv = Uint8Array.from(random(SEAL_IV_BYTES));
  const box = await sealBytes(key.bytes, utf8(JSON.stringify(value)), utf8(purpose), iv);
  return Buffer.concat([box.iv, box.tag, box.ciphertext]);
}

/** What `seal` stored, or undefined if it does not open for this purpose under this key. */
async function open(
  key: SealingKey,
  purpose: string,
  row: { sealed: Uint8Array; keyVersion: number } | undefined,
): Promise<unknown> {
  if (row === undefined || row.keyVersion !== key.version || row.sealed.length < HEAD) return undefined;
  const sealed = Uint8Array.from(row.sealed);
  try {
    const plain = await openBytes(
      key.bytes,
      {
        iv: sealed.slice(0, SEAL_IV_BYTES),
        tag: sealed.slice(SEAL_IV_BYTES, HEAD),
        ciphertext: sealed.slice(HEAD),
      },
      utf8(purpose),
    );
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(plain)) as unknown;
  } catch {
    return undefined;
  }
}

type SealedRow = { sealed: Uint8Array; keyVersion: number };

const answerPurpose = (key: ExtractionCacheKey) => `clearshade-extraction-cache:v1:${cacheKeyText(key)}`;
const pagePurpose = (key: PageCacheKey) =>
  `clearshade-page-cache:v1:${JSON.stringify([key.sha256, key.page, key.version])}`;

export class PgExtractionCache implements ExtractionCache {
  constructor(
    private readonly db: SqlClient,
    private readonly key: SealingKey,
    private readonly random: RandomBytes,
  ) {}

  async get(key: ExtractionCacheKey): Promise<CachedAnswer | undefined> {
    const { rows } = await this.db.query<SealedRow>(
      `select sealed, key_version as "keyVersion" from ai_extraction_cache
       where sha256 = $1 and doc_type = $2 and prompt_version = $3 and model = $4`,
      [key.sha256, key.docType, key.promptVersion, key.model],
    );
    const value = await open(this.key, answerPurpose(key), rows[0]);
    if (typeof value !== "object" || value === null) return undefined;
    const { model, output } = value as { model?: unknown; output?: unknown };
    // The answer itself is checked by whoever reads it, as an answer fresh from the model is.
    return typeof model === "string" && model !== "" ? { model, output } : undefined;
  }

  async set(key: ExtractionCacheKey, answer: CachedAnswer): Promise<void> {
    const sealed = await seal(this.key, this.random, answerPurpose(key), {
      model: answer.model,
      output: answer.output,
    });
    await this.db.query(
      `insert into ai_extraction_cache (sha256, doc_type, prompt_version, model, sealed, key_version)
       values ($1, $2, $3, $4, $5, $6)
       on conflict (sha256, doc_type, prompt_version, model)
       do update set sealed = excluded.sealed, key_version = excluded.key_version, created_at = now()`,
      [key.sha256, key.docType, key.promptVersion, key.model, sealed, this.key.version],
    );
  }
}

export class PgPageVisibilityCache implements PageVisibilityCache {
  constructor(
    private readonly db: SqlClient,
    private readonly key: SealingKey,
    private readonly random: RandomBytes,
  ) {}

  /** The page as it was stored, unchecked: the job checks every page it uses (`checkedPage`). */
  async get(key: PageCacheKey): Promise<unknown> {
    if (!Number.isSafeInteger(key.page) || key.page < 1) return undefined;
    const { rows } = await this.db.query<SealedRow>(
      `select sealed, key_version as "keyVersion" from ai_page_cache
       where sha256 = $1 and page = $2 and version = $3`,
      [key.sha256, key.page, key.version],
    );
    return open(this.key, pagePurpose(key), rows[0]);
  }

  async set(key: PageCacheKey, painted: PageVisibility): Promise<void> {
    const sealed = await seal(this.key, this.random, pagePurpose(key), painted);
    await this.db.query(
      `insert into ai_page_cache (sha256, page, version, sealed, key_version)
       values ($1, $2, $3, $4, $5)
       on conflict (sha256, page, version)
       do update set sealed = excluded.sealed, key_version = excluded.key_version, created_at = now()`,
      [key.sha256, key.page, key.version, sealed, this.key.version],
    );
  }
}
