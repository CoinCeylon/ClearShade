/*
 * Where a webhook may be sent (issue #58). Outside demo mode only https is allowed, and the
 * address the name resolves to must be a public one. Demo mode also allows http://localhost and
 * http://127.0.0.1 so the sample receiver can run on this machine. Link-local and private ranges
 * are refused either way, including the cloud metadata address.
 */

export type Lookup = (hostname: string) => Promise<string[]>;

const LOOPBACK = new Set(["localhost", "127.0.0.1", "::1"]);

function ipv4(address: string): number[] | undefined {
  const parts = address.split(".");
  if (parts.length !== 4) return undefined;
  const numbers = parts.map((part) => (/^[0-9]{1,3}$/.test(part) ? Number(part) : NaN));
  if (numbers.some((part) => !Number.isInteger(part) || part > 255)) return undefined;
  return numbers;
}

/** True for loopback, private, link-local, and the metadata address. */
export function isBlockedAddress(address: string): boolean {
  const lower = address.toLowerCase();
  if (lower === "::1" || lower.startsWith("fe80:") || lower.startsWith("fc") || lower.startsWith("fd"))
    return true;
  const v4 = ipv4(address);
  if (v4 === undefined) return false;
  const [a, b] = v4;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b !== undefined && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b !== undefined && b >= 64 && b <= 127) return true;
  return false;
}

/**
 * The URL to call, or a short reason it was refused. `lookup` resolves the host; tests pass a
 * fixed map so nothing on the network is asked.
 */
export async function webhookTarget(
  raw: string,
  demoMode: boolean,
  lookup: Lookup,
): Promise<{ ok: true; url: URL } | { ok: false; reason: string }> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, reason: "not a url" };
  }
  if (url.username !== "" || url.password !== "") return { ok: false, reason: "credentials in the url" };
  const loopback = LOOPBACK.has(url.hostname);
  if (url.protocol === "http:") {
    if (!(demoMode && loopback)) return { ok: false, reason: "https is required" };
  } else if (url.protocol !== "https:") {
    return { ok: false, reason: "https is required" };
  }
  if (loopback && demoMode) return { ok: true, url };
  if (isBlockedAddress(url.hostname)) return { ok: false, reason: "that address is not public" };
  let addresses: string[];
  try {
    addresses = await lookup(url.hostname);
  } catch {
    return { ok: false, reason: "the name did not resolve" };
  }
  if (addresses.length === 0 || addresses.some((address) => isBlockedAddress(address)))
    return { ok: false, reason: "that address is not public" };
  return { ok: true, url };
}
