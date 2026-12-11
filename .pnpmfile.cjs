// @ts-check
/*
 * Keeps the worker's packages out of the other apps' tools.
 *
 * jsdom, vitest and next each name an optional peer that they use only if it happens to be installed.
 * The worker installs two of those for its own reasons: `@napi-rs/canvas` comes with pdfjs-dist, and
 * `@opentelemetry/api` with the Anthropic SDK. pnpm then links them into every jsdom, vitest and next in
 * the workspace, which changes how the web app's and the bank console's tests run. Dropping the three
 * optional peers here leaves those tools exactly as they were before the worker had these packages.
 */
const UNUSED_OPTIONAL_PEERS = {
  jsdom: "@napi-rs/canvas",
  vitest: "@opentelemetry/api",
  next: "@opentelemetry/api",
};

/** @param {{ name?: string, peerDependencies?: Record<string, string>, peerDependenciesMeta?: Record<string, unknown> }} pkg */
function readPackage(pkg) {
  const peer = pkg.name === undefined ? undefined : UNUSED_OPTIONAL_PEERS[pkg.name];
  if (peer !== undefined) {
    if (pkg.peerDependencies) delete pkg.peerDependencies[peer];
    if (pkg.peerDependenciesMeta) delete pkg.peerDependenciesMeta[peer];
  }
  return pkg;
}

module.exports = { hooks: { readPackage } };
