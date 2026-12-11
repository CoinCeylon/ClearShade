import { describe, expect, it } from "vitest";

import {
  documentAad,
  fromBase64,
  hex,
  openBytes,
  openDocument,
  SEAL_ALGORITHM,
  sealBytes,
  sealDocument,
  SealError,
  SealMetadata,
  toBase64,
  utf8,
  type StoredDocumentIdentity,
} from "../src/index.js";

/* Fixed, obviously fake bytes: 32 of 0x01 for a key, 12 of 0x02 for an IV. Keys to nothing. */
const KEY = new Uint8Array(32).fill(1);
const OTHER_KEY = new Uint8Array(32).fill(3);
const IV = new Uint8Array(12).fill(2);
const AAD = utf8("what these bytes are for");
const PLAIN = utf8("%PDF-1.7 a fictional invoice of Demo Tea Exporters");

const IDENTITY: StoredDocumentIdentity = {
  documentId: "5e7e0d1b-00d1-4000-8000-000000000001",
  titleId: "5e".repeat(32),
  type: "invoice",
  sha256: "ab".repeat(32),
};

const code = async (work: Promise<unknown>) =>
  work.then(
    () => "opened",
    (error: unknown) => (error instanceof SealError ? error.code : "another error"),
  );

describe("sealing bytes", () => {
  it("gives a ciphertext of the same length that is not the plaintext, and a 16-byte tag", async () => {
    const box = await sealBytes(KEY, PLAIN, AAD, IV);
    expect(box.ciphertext).toHaveLength(PLAIN.length);
    expect(hex(box.ciphertext)).not.toBe(hex(PLAIN));
    expect(box.tag).toHaveLength(16);
    expect(hex(box.iv)).toBe(hex(IV));
    // No run of the plaintext is left readable.
    expect(Buffer.from(box.ciphertext).includes(Buffer.from("PDF"))).toBe(false);
    expect(Buffer.from(box.ciphertext).includes(Buffer.from("Demo Tea"))).toBe(false);
  });

  it("is AES-256-GCM as any other implementation makes it: a known answer", async () => {
    // Worked out independently with Node's own cipher (createCipheriv), not with the code under test.
    const { createCipheriv } = await import("node:crypto");
    const cipher = createCipheriv("aes-256-gcm", KEY, IV);
    cipher.setAAD(AAD);
    const expected = Buffer.concat([cipher.update(PLAIN), cipher.final()]);
    const box = await sealBytes(KEY, PLAIN, AAD, IV);
    expect(hex(box.ciphertext)).toBe(expected.toString("hex"));
    expect(hex(box.tag)).toBe(cipher.getAuthTag().toString("hex"));
  });

  it("opens again to the same bytes, an empty file included", async () => {
    const box = await sealBytes(KEY, PLAIN, AAD, IV);
    expect(hex(await openBytes(KEY, box, AAD))).toBe(hex(PLAIN));
    const empty = await sealBytes(KEY, new Uint8Array(0), AAD, IV);
    expect(empty.ciphertext).toHaveLength(0);
    expect(await openBytes(KEY, empty, AAD)).toHaveLength(0);
  });

  it("does not open with another key, other additional data, or after any byte changed", async () => {
    const box = await sealBytes(KEY, PLAIN, AAD, IV);
    expect(await code(openBytes(OTHER_KEY, box, AAD))).toBe("cannot-open");
    expect(await code(openBytes(KEY, box, utf8("what these bytes are fo")))).toBe("cannot-open");
    expect(await code(openBytes(KEY, box, new Uint8Array(0)))).toBe("cannot-open");
    const flip = (bytes: Uint8Array, at: number) => {
      const copy = Uint8Array.from(bytes);
      copy[at] = (copy[at] ?? 0) ^ 1;
      return copy;
    };
    for (const at of [0, 7, PLAIN.length - 1])
      expect(await code(openBytes(KEY, { ...box, ciphertext: flip(box.ciphertext, at) }, AAD))).toBe(
        "cannot-open",
      );
    for (const at of [0, 15])
      expect(await code(openBytes(KEY, { ...box, tag: flip(box.tag, at) }, AAD))).toBe("cannot-open");
    expect(await code(openBytes(KEY, { ...box, iv: flip(box.iv, 0) }, AAD))).toBe("cannot-open");
    expect(await code(openBytes(KEY, { ...box, ciphertext: box.ciphertext.slice(1) }, AAD))).toBe(
      "cannot-open",
    );
  });

  it("refuses a key, an IV or a box of the wrong size before it does anything", async () => {
    for (const size of [0, 16, 31, 33]) {
      expect(await code(sealBytes(new Uint8Array(size), PLAIN, AAD, IV))).toBe("bad-key");
      const box = await sealBytes(KEY, PLAIN, AAD, IV);
      expect(await code(openBytes(new Uint8Array(size), box, AAD))).toBe("bad-key");
    }
    for (const size of [0, 11, 13, 16])
      expect(await code(sealBytes(KEY, PLAIN, AAD, new Uint8Array(size)))).toBe("bad-iv");
    const box = await sealBytes(KEY, PLAIN, AAD, IV);
    expect(await code(openBytes(KEY, { ...box, iv: new Uint8Array(11) }, AAD))).toBe("bad-box");
    expect(await code(openBytes(KEY, { ...box, tag: box.tag.slice(0, 12) }, AAD))).toBe("bad-box");
  });

  it("an error says which step failed and nothing of the key or the bytes", async () => {
    const error: unknown = await openBytes(OTHER_KEY, await sealBytes(KEY, PLAIN, AAD, IV), AAD).catch(
      (thrown: unknown) => thrown,
    );
    expect(error).toBeInstanceOf(SealError);
    expect((error as Error).message).toBe("seal: cannot-open");
    expect("cause" in (error as Error)).toBe(false);
  });

  it("leaves the caller's buffers as they were", async () => {
    const key = Uint8Array.from(KEY);
    const plain = Uint8Array.from(PLAIN);
    const iv = Uint8Array.from(IV);
    const box = await sealBytes(key, plain, AAD, iv);
    expect([hex(key), hex(plain), hex(iv)]).toEqual([hex(KEY), hex(PLAIN), hex(IV)]);
    iv.fill(9);
    expect(hex(box.iv)).toBe(hex(IV));
  });
});

describe("base64", () => {
  it("writes and reads bytes as standard base64", () => {
    expect(toBase64(utf8("hello"))).toBe("aGVsbG8=");
    expect(toBase64(new Uint8Array(0))).toBe("");
    expect(hex(fromBase64("aGVsbG8="))).toBe(hex(utf8("hello")));
    const all = Uint8Array.from({ length: 256 }, (_, index) => index);
    expect(toBase64(all)).toBe(Buffer.from(all).toString("base64"));
    expect(hex(fromBase64(toBase64(all)))).toBe(hex(all));
  });

  it("gives no bytes for text that is not base64", () => {
    for (const text of ["aGVsbG8", "a b c d", "aGVs-G8=", "====", "é", "aGVsbG8=\n"])
      expect(fromBase64(text), text).toHaveLength(0);
  });
});

describe("a stored document", () => {
  const key = { bytes: KEY, version: 1 };

  it("is sealed for its own row: the additional data names the document, title, type and hash", () => {
    expect(new TextDecoder().decode(documentAad(IDENTITY))).toBe(
      `clearshade-document:v1:${IDENTITY.documentId}:${IDENTITY.titleId}:invoice:${IDENTITY.sha256}`,
    );
    for (const wrong of [
      { ...IDENTITY, documentId: "not-a-uuid" },
      { ...IDENTITY, titleId: "5E".repeat(32) },
      { ...IDENTITY, sha256: "ab" },
      { ...IDENTITY, type: "invoice:extra" },
      { ...IDENTITY, extra: 1 },
    ])
      expect(() => documentAad(wrong as StoredDocumentIdentity)).toThrow();
  });

  it("is stored as ciphertext, with what is needed to open it and no key", async () => {
    const sealed = await sealDocument(key, IDENTITY, PLAIN, IV);
    expect(sealed.encryption).toEqual({
      algorithm: "AES-256-GCM",
      iv: toBase64(IV),
      tag: expect.stringMatching(/^[A-Za-z0-9+/]{22}==$/) as string,
      keyVersion: 1,
    });
    expect(SEAL_ALGORITHM).toBe("AES-256-GCM");
    expect(JSON.stringify(sealed.encryption)).not.toContain(toBase64(KEY));
    expect(Buffer.from(sealed.ciphertext).includes(Buffer.from("%PDF-"))).toBe(false);
    expect(hex(await openDocument(key, IDENTITY, sealed.ciphertext, sealed.encryption))).toBe(hex(PLAIN));
  });

  it.each([
    ["another document's ID", { documentId: "5e7e0d1b-00d2-4000-8000-000000000002" }],
    ["another title", { titleId: "6f".repeat(32) }],
    ["another type", { type: "lc_terms" as const }],
    ["another hash", { sha256: "cd".repeat(32) }],
  ])("does not open in the place of a row with %s", async (_, change) => {
    const sealed = await sealDocument(key, IDENTITY, PLAIN, IV);
    expect(
      await code(openDocument(key, { ...IDENTITY, ...change }, sealed.ciphertext, sealed.encryption)),
    ).toBe("cannot-open");
  });

  it("does not open under another key or key version, or with metadata that is not what was stored", async () => {
    const sealed = await sealDocument(key, IDENTITY, PLAIN, IV);
    const open = (using: typeof key, encryption: unknown) =>
      code(openDocument(using, IDENTITY, sealed.ciphertext, encryption));
    expect(await open({ bytes: OTHER_KEY, version: 1 }, sealed.encryption)).toBe("cannot-open");
    expect(await open({ bytes: KEY, version: 2 }, sealed.encryption)).toBe("cannot-open");
    expect(await open(key, { ...sealed.encryption, keyVersion: 2 })).toBe("cannot-open");
    expect(await open(key, { ...sealed.encryption, algorithm: "AES-256-CBC" })).toBe("bad-box");
    expect(await open(key, { ...sealed.encryption, iv: "AAAA" })).toBe("bad-box");
    expect(await open(key, { ...sealed.encryption, tag: undefined })).toBe("bad-box");
    expect(await open(key, { ...sealed.encryption, key: toBase64(KEY) })).toBe("bad-box");
    expect(await open(key, null)).toBe("bad-box");
    expect(await open(key, "AES-256-GCM")).toBe("bad-box");
  });

  it("the metadata is exactly four members", () => {
    expect(Object.keys(SealMetadata.shape).sort()).toEqual(["algorithm", "iv", "keyVersion", "tag"]);
    for (const keyVersion of [0, -1, 1.5, "1"])
      expect(
        SealMetadata.safeParse({
          algorithm: "AES-256-GCM",
          iv: toBase64(IV),
          tag: toBase64(new Uint8Array(16)),
          keyVersion,
        }).success,
      ).toBe(false);
  });
});
