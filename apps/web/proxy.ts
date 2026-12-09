import { NextResponse, type NextRequest } from "next/server";

import { config as publicConfig } from "./lib/config";
import { buildCsp, isWalletPage, originOf, STATIC_SECURITY_HEADERS } from "./lib/csp";

/*
 * Runs before every page request (Next.js 16 calls this file `proxy`; it was `middleware`).
 * It makes a fresh nonce, tells Next.js about it through the request headers so the framework
 * stamps its own scripts with it, and sends the policy to the browser.
 */
export function proxy(request: NextRequest): NextResponse {
  const nonce = btoa(crypto.randomUUID());
  const { pathname } = request.nextUrl;
  const csp = buildCsp({
    nonce,
    development: process.env.NODE_ENV === "development",
    // The verify page reads the chain through this site's own relay (/api/chain), so the only
    // other origin a page may call is the platform API.
    connect: [originOf(publicConfig.apiUrl)],
    // The importer's pages load the wallet library, which compiles WebAssembly. No other page may.
    wasm: isWalletPage(pathname),
  });

  const requestHeaders = new Headers(request.headers);
  requestHeaders.set("x-nonce", nonce);
  requestHeaders.set("content-security-policy", csp);

  const response = NextResponse.next({ request: { headers: requestHeaders } });
  response.headers.set("content-security-policy", csp);
  for (const [name, value] of Object.entries(STATIC_SECURITY_HEADERS)) response.headers.set(name, value);
  // A verify link from a bill's QR code carries the document salt in its query. Links from that
  // page go to block explorers, so it sends no referrer at all.
  if (pathname === "/verify" || pathname.startsWith("/verify/"))
    response.headers.set("Referrer-Policy", "no-referrer");
  return response;
}

export const config = {
  matcher: [
    // Everything except build assets and image files, which carry no markup to protect.
    { source: "/((?!_next/static|_next/image|favicon.ico|.*\\.(?:png|jpg|jpeg|svg|webp|ico|woff2)$).*)" },
  ],
};
