import { assertLength, utf8 } from "./bytes.js";
import { hmacSha256 } from "./hash.js";
import { normaliseBlNumber } from "./normalise.js";

const DOMAIN = "clearshade:shipment:v1";
const CARRIER_CODE = /^[A-Z0-9]{2,10}$/;

/** Upper-cases and validates a registry carrier code (2 to 10 of A-Z, 0-9). */
export function normaliseCarrierCode(carrierCode: string): string {
  const code = carrierCode.toUpperCase();
  if (!CARRIER_CODE.test(code)) throw new RangeError("carrier code must be 2 to 10 characters A-Z or 0-9");
  return code;
}

/**
 * The Midnight shipment key (DESIGN §6.1):
 * HMAC-SHA-256(pepper, "clearshade:shipment:v1" || carrier_code || 0x00 || normalise(bl_number)).
 * Computed only in bank nodes; the pepper never enters a proof or a log.
 */
export function shipmentKey(pepper: Uint8Array, carrierCode: string, blNumber: string): Uint8Array {
  assertLength("pepper", pepper, 32);
  const code = normaliseCarrierCode(carrierCode);
  return hmacSha256(pepper, utf8(DOMAIN), utf8(code), Uint8Array.of(0), utf8(normaliseBlNumber(blNumber)));
}
