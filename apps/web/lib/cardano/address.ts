/*
 * Cardano addresses as bytes (CIP-19), and their Bech32 text form (BIP-173, without the length
 * limit, as Cardano uses it). Used to compare where a transaction pays with whom it should pay.
 */

const ALPHABET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
const GENERATORS = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];

function polymod(values: number[]): number {
  let check = 1;
  for (const value of values) {
    const top = check >>> 25;
    check = ((check & 0x1ffffff) << 5) ^ value;
    GENERATORS.forEach((generator, bit) => {
      if ((top >>> bit) & 1) check ^= generator;
    });
  }
  return check;
}

const expand = (prefix: string) => [
  ...[...prefix].map((letter) => letter.charCodeAt(0) >>> 5),
  0,
  ...[...prefix].map((letter) => letter.charCodeAt(0) & 31),
];

/** The bytes of a Bech32 string with exactly this prefix, or undefined if it is not one. */
export function bech32Decode(text: string, prefix: string): Uint8Array | undefined {
  if (!text.startsWith(`${prefix}1`) || text.length > 1000) return undefined;
  // Capitals are not in the alphabet, so a string in capitals is refused here too.
  const words = [...text.slice(prefix.length + 1)].map((letter) => ALPHABET.indexOf(letter));
  if (words.length < 6 || words.includes(-1)) return undefined;
  if (polymod([...expand(prefix), ...words]) !== 1) return undefined;

  const bytes: number[] = [];
  let buffer = 0;
  let bits = 0;
  for (const word of words.slice(0, -6)) {
    buffer = ((buffer << 5) | word) & 0xfff;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((buffer >>> bits) & 0xff);
    }
  }
  // What is left over is padding: fewer than five bits, all zero.
  if (bits >= 5 || (buffer & ((1 << bits) - 1)) !== 0) return undefined;
  return Uint8Array.from(bytes);
}

export function bech32Encode(prefix: string, bytes: Uint8Array): string {
  const words: number[] = [];
  let buffer = 0;
  let bits = 0;
  for (const byte of bytes) {
    buffer = ((buffer << 8) | byte) & 0x1fff;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      words.push((buffer >>> bits) & 31);
    }
  }
  if (bits > 0) words.push((buffer << (5 - bits)) & 31);
  const check = polymod([...expand(prefix), ...words, 0, 0, 0, 0, 0, 0]) ^ 1;
  const checksum = [0, 1, 2, 3, 4, 5].map((index) => (check >>> (5 * (5 - index))) & 31);
  return `${prefix}1${[...words, ...checksum].map((word) => ALPHABET[word]).join("")}`;
}

/** The bytes of a test-network address written in Bech32 (`addr_test1…`), or undefined. */
export function testAddressBytes(address: string): Uint8Array | undefined {
  return bech32Decode(address, "addr_test");
}

export type PaymentPart = {
  /** 0 on every test network, 1 on mainnet. */
  network: number;
  /** Who can spend from the address: one key, or a script. */
  kind: "key" | "script";
  /** 28 bytes, lower-case hexadecimal. */
  hash: string;
};

/**
 * The payment part of a Shelley address (types 0 to 7). Undefined for anything else: a Byron
 * address, a stake address, or bytes of the wrong length.
 */
export function paymentPartOf(address: Uint8Array): PaymentPart | undefined {
  const header = address[0];
  if (header === undefined) return undefined;
  const type = header >>> 4;
  if (type > 7) return undefined;
  // 0 to 3: payment part and stake part. 4, 5: payment part and a pointer. 6, 7: payment part alone.
  const length = address.length;
  if (type <= 3 ? length !== 57 : type <= 5 ? length < 30 || length > 60 : length !== 29) return undefined;
  let hash = "";
  for (const byte of address.subarray(1, 29)) hash += byte.toString(16).padStart(2, "0");
  return { network: header & 0x0f, kind: type % 2 === 0 ? "key" : "script", hash };
}
