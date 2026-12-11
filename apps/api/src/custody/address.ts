/*
 * Cardano addresses, as far as the signing policy needs them: whose they are (the payment
 * credential), which network they are for, and their exact bytes for comparison. An address is
 * handled as lower-case hexadecimal of its bytes; `addressToHex` reads the bech32 form.
 */

export class AddressError extends Error {
  override name = "AddressError";
}

const CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
const GENERATOR = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];

function polymod(values: number[]): number {
  let check = 1;
  for (const value of values) {
    const top = check >>> 25;
    check = ((check & 0x1ffffff) << 5) ^ value;
    for (let bit = 0; bit < 5; bit += 1) if ((top >>> bit) & 1) check ^= GENERATOR[bit] ?? 0;
  }
  return check;
}

/** The bytes of a bech32 address (`addr_test1…`), with its checksum verified. Test networks only. */
export function addressToHex(bech32: string): string {
  const text = bech32.toLowerCase();
  if (text !== bech32) throw new AddressError("an address must be in lower case");
  const split = text.lastIndexOf("1");
  const prefix = text.slice(0, split);
  if (prefix !== "addr_test") throw new AddressError("not a test-network address (addr_test1…)");
  const words: number[] = [];
  for (const character of text.slice(split + 1)) {
    const word = CHARSET.indexOf(character);
    if (word === -1) throw new AddressError("a character that bech32 does not use");
    words.push(word);
  }
  const expanded = [...prefix].map((c) => c.charCodeAt(0) >>> 5);
  expanded.push(0, ...[...prefix].map((c) => c.charCodeAt(0) & 31));
  if (words.length < 6 || polymod([...expanded, ...words]) !== 1)
    throw new AddressError("the checksum is wrong");

  // Five-bit words to bytes; the padding bits at the end must be zero.
  let buffer = 0;
  let bits = 0;
  let hex = "";
  for (const word of words.slice(0, -6)) {
    buffer = (buffer << 5) | word;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      hex += ((buffer >>> bits) & 0xff).toString(16).padStart(2, "0");
    }
  }
  if (bits >= 5 || (buffer & ((1 << bits) - 1)) !== 0) throw new AddressError("the padding is wrong");
  const parsed = describeAddress(hex);
  if (parsed === undefined || parsed.networkId !== 0) throw new AddressError("not a test-network address");
  return hex;
}

export type AddressInfo = {
  /** 0 is a test network, 1 is mainnet. */
  networkId: number;
  /** Who can spend from it: a key hash or a script hash, 28 bytes in hexadecimal. */
  payment: { kind: "key" | "script"; hash: string };
  /** Whether the address has no staking part. */
  enterprise: boolean;
};

const HEX = /^(?:[0-9a-f]{2})+$/;

/**
 * What an address is, from its bytes in hexadecimal, or undefined for anything that is not a
 * Shelley payment address of the right length (Byron and reward addresses included).
 */
export function describeAddress(hex: string): AddressInfo | undefined {
  if (!HEX.test(hex)) return undefined;
  const header = Number.parseInt(hex.slice(0, 2), 16);
  const type = header >> 4;
  const length = hex.length / 2;
  // 0 to 3: payment and stake credentials (57 bytes). 4 and 5: pointer. 6 and 7: enterprise (29 bytes).
  if (type > 7) return undefined;
  if (type <= 3 && length !== 57) return undefined;
  if (type >= 6 && length !== 29) return undefined;
  if ((type === 4 || type === 5) && (length < 30 || length > 57)) return undefined;
  return {
    networkId: header & 0x0f,
    payment: { kind: type % 2 === 1 ? "script" : "key", hash: hex.slice(2, 58) },
    enterprise: type >= 6,
  };
}

/** The enterprise address of a script on a test network: one header byte and the script hash. */
export function enterpriseScriptAddressHex(scriptHash: string): string {
  if (!/^[0-9a-f]{56}$/.test(scriptHash)) throw new AddressError("a script hash is 28 bytes in hexadecimal");
  return `70${scriptHash}`;
}
