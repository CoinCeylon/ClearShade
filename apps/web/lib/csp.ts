/*
 * Security headers for every page (DESIGN §12.1, threat T19).
 *
 * Scripts and styles run only if they come from this site or carry the nonce made for this one
 * request, so markup injected into a page cannot run code. Inline `style="…"` attributes are
 * refused too: use classes.
 */

export type CspInput = {
  nonce: string;
  /** Development needs `eval` for the framework's error overlay and hot reload. */
  development: boolean;
  /** Origins the browser may call: the platform API and Koios. Undefined entries are skipped. */
  connect: (string | undefined)[];
  /**
   * Whether the page may compile WebAssembly. Only the importer's wallet pages: the wallet library
   * (Mesh) compiles WebAssembly when it loads. This allows WebAssembly and nothing else: `eval`
   * and `new Function` stay refused.
   */
  wasm?: boolean;
};

/** The pages that load the wallet library: the importer portal (issue #47). */
export function isWalletPage(pathname: string): boolean {
  return pathname === "/importer" || pathname.startsWith("/importer/");
}

export function originOf(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    return new URL(url).origin;
  } catch {
    // A relative URL (the stand-in API) is this site, which 'self' already covers.
    return undefined;
  }
}

export function buildCsp({ nonce, development, connect, wasm = false }: CspInput): string {
  const origins = [...new Set(connect.filter((origin): origin is string => Boolean(origin)))];
  const directives = [
    `default-src 'self'`,
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${development ? " 'unsafe-eval'" : ""}${
      wasm ? " 'wasm-unsafe-eval'" : ""
    }`,
    `style-src 'self' 'nonce-${nonce}'`,
    `img-src 'self' data: blob:`,
    `connect-src ${["'self'", ...origins].join(" ")}`,
    `font-src 'self'`,
    `object-src 'none'`,
    `base-uri 'none'`,
    `form-action 'self'`,
    `frame-ancestors 'none'`,
  ];
  return directives.join("; ");
}

export const STATIC_SECURITY_HEADERS: Record<string, string> = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
};
