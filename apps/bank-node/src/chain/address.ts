/*
 * Cardano addresses as bytes. The chain reader and the deployment file give addresses as bech32
 * text; a transaction holds them as bytes. The signing policy compares bytes.
 *
 * The first byte of a Shelley address: the high four bits are the kind, the low four the network
 * (0 a test network, 1 mainnet). Kinds 0 to 3 are base addresses, 4 and 5 pointers, 6 and 7
 * enterprise; an odd kind is paid to a script, an even one to a key.
 */

const CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
const GENERATOR = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];

function polymod(values: number[]): number {
  let checksum = 1;
  for (const value of values) {
    const top = checksum >>> 25;
    checksum = ((checksum & 0x1ffffff) << 5) ^ value;
    for (let bit = 0; bit < 5; bit += 1) if ((top >>> bit) & 1) checksum ^= GENERATOR[bit] ?? 0;
  }
  return checksum;
}

export class AddressError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AddressError";
  }
}

/** The bytes of a bech32 address (`addr_test1…`), in hexadecimal. Checks the checksum. */
export function addressHex(bech32: string): string {
  const separator = bech32.lastIndexOf("1");
  if (bech32 !== bech32.toLowerCase() || separator < 1 || separator + 7 > bech32.length)
    throw new AddressError("not a bech32 address");
  const prefix = bech32.slice(0, separator);
  const data: number[] = [];
  for (const character of bech32.slice(separator + 1)) {
    const value = CHARSET.indexOf(character);
    if (value === -1) throw new AddressError("not a bech32 address");
    data.push(value);
  }
  const expanded = [
    ...[...prefix].map((character) => character.charCodeAt(0) >>> 5),
    0,
    ...[...prefix].map((character) => character.charCodeAt(0) & 31),
  ];
  if (polymod([...expanded, ...data]) !== 1) throw new AddressError("the address's checksum is wrong");

  // 5-bit groups to bytes, without the 6 checksum groups.
  const bytes: number[] = [];
  let buffer = 0;
  let bits = 0;
  for (const value of data.slice(0, -6)) {
    buffer = (buffer << 5) | value;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((buffer >>> bits) & 0xff);
    }
  }
  if (bits >= 5 || (buffer & ((1 << bits) - 1)) !== 0) throw new AddressError("the address has stray bits");
  if (prefix !== "addr_test" && prefix !== "addr") throw new AddressError("not a payment address");
  if (bytes.length !== 29 && bytes.length !== 57) throw new AddressError("the address has the wrong length");
  return Buffer.from(bytes).toString("hex");
}

/** The network of an address in hexadecimal: 0 for a test network, 1 for mainnet. */
export const addressNetwork = (hexAddress: string): number => Number.parseInt(hexAddress.slice(1, 2), 16);

/** Whether an address in hexadecimal is paid to a script and not to a key. */
export function isScriptAddress(hexAddress: string): boolean {
  const kind = Number.parseInt(hexAddress.slice(0, 1), 16);
  return kind <= 7 && kind % 2 === 1;
}

/** The enterprise address, in hexadecimal, of a script on a test network. */
export const scriptAddressHex = (scriptHash: string): string => `70${scriptHash}`;
