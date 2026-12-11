/*
 * A webhook secret has to be signed with, so it is stored sealed rather than hashed (issue #58).
 * The secret is sealed under a one-time key, and that key is sealed under the master key.
 * What is stored is two byte strings: the sealed secret and the sealed key. Neither is the secret.
 *
 * This is not a custody key. Custody keys are opened only in custody/keystore.ts. The box here is
 * 12 bytes of iv, then the 16-byte tag, then the body.
 */
import { randomBytes } from "node:crypto";

export type Sealed = { ciphertext: Buffer; wrappedKey: Buffer };

const AES = { name: "AES-GCM", length: 256 } as const;

function aesKey(raw: Buffer, usage: "encrypt" | "decrypt") {
  return crypto.subtle.importKey("raw", new Uint8Array(raw), AES, false, [usage]);
}

async function seal(key: Buffer, plaintext: Buffer): Promise<Buffer> {
  const iv = randomBytes(12);
  const boxed = Buffer.from(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: new Uint8Array(iv), tagLength: 128 },
      await aesKey(key, "encrypt"),
      new Uint8Array(plaintext),
    ),
  );
  const tag = boxed.subarray(boxed.length - 16);
  const body = boxed.subarray(0, boxed.length - 16);
  return Buffer.concat([iv, tag, body]);
}

async function unseal(key: Buffer, box: Buffer): Promise<Buffer> {
  const iv = box.subarray(0, 12);
  const tag = box.subarray(12, 28);
  const body = box.subarray(28);
  const plain = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: new Uint8Array(iv), tagLength: 128 },
    await aesKey(key, "decrypt"),
    new Uint8Array(Buffer.concat([body, tag])),
  );
  return Buffer.from(plain);
}

export async function sealWebhookSecret(masterKey: Buffer, secret: Buffer): Promise<Sealed> {
  if (masterKey.length !== 32) throw new Error("the webhook master key is 32 bytes");
  const dek = randomBytes(32);
  return { ciphertext: await seal(dek, secret), wrappedKey: await seal(masterKey, dek) };
}

export async function openWebhookSecret(masterKey: Buffer, sealed: Sealed): Promise<Buffer> {
  const dek = await unseal(masterKey, sealed.wrappedKey);
  return unseal(dek, sealed.ciphertext);
}
