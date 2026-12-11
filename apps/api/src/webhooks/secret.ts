/*
 * A webhook secret has to be signed with, so it is stored sealed rather than hashed (issue #58).
 * The secret is sealed under a one-time key, and that key is sealed under the custody master key.
 * What is stored is two byte strings: the sealed secret and the sealed key. Neither is the secret.
 */
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

export type Sealed = { ciphertext: Buffer; wrappedKey: Buffer };

function seal(key: Buffer, plaintext: Buffer): Buffer {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const body = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]);
}

function open(key: Buffer, box: Buffer): Buffer {
  const iv = box.subarray(0, 12);
  const tag = box.subarray(12, 28);
  const body = box.subarray(28);
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(body), decipher.final()]);
}

export function sealWebhookSecret(masterKey: Buffer, secret: Buffer): Sealed {
  if (masterKey.length !== 32) throw new Error("the webhook master key is 32 bytes");
  const dek = randomBytes(32);
  return { ciphertext: seal(dek, secret), wrappedKey: seal(masterKey, dek) };
}

export function openWebhookSecret(masterKey: Buffer, sealed: Sealed): Buffer {
  const dek = open(masterKey, sealed.wrappedKey);
  return open(dek, sealed.ciphertext);
}
