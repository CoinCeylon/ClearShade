import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";

import type { NextConfig } from "next";

/*
 * The repository keeps one `.env` at its root. Next.js only reads env files beside the app, so the
 * values the web app needs are copied in from the root file here. Only `NEXT_PUBLIC_*` names and
 * the names listed below are copied: the web server has no use for the secrets in that file and
 * must not hold them.
 */
/** Server-side settings that are not secrets. KOIOS_URL: where the read-only chain relay reads from. */
const SERVER_NAMES = new Set(["KOIOS_URL"]);
try {
  const rootEnv = parseEnv(readFileSync(fileURLToPath(new URL("../../.env", import.meta.url)), "utf8"));
  for (const [name, value] of Object.entries(rootEnv)) {
    const wanted = name.startsWith("NEXT_PUBLIC_") || SERVER_NAMES.has(name);
    if (wanted && value !== undefined && process.env[name] === undefined) {
      process.env[name] = value;
    }
  }
} catch {
  // No root .env (CI, containers): the process environment and the defaults in lib/config.ts apply.
}

const config: NextConfig = {
  transpilePackages: ["@clearshade/ui", "@clearshade/shared"],
  poweredByHeader: false,
  reactStrictMode: true,
  // `next dev` would otherwise write an AGENTS.md here with its own advice for coding agents.
  // The repository's rules for agents are the team's to write, so that is switched off.
  agentRules: false,
  experimental: { agentUpgrade: false },
  // The pictures in public/art carry a version in their names, so a browser may keep them for good.
  headers: () =>
    Promise.resolve([
      {
        source: "/art/:file*",
        headers: [{ key: "Cache-Control", value: "public, max-age=31536000, immutable" }],
      },
    ]),
};

export default config;
