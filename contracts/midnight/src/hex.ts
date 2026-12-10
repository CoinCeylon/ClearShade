const HEX = "0123456789abcdef";

/** Lower-case hex. Written out here so the package needs no Node API. */
export function toHex(bytes: Uint8Array): string {
  let out = "";
  for (const byte of bytes) out += `${HEX[byte >> 4]}${HEX[byte & 15]}`;
  return out;
}
