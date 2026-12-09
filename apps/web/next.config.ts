import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";

import type { NextConfig } from "next";

/*
 * The repository keeps one `.env` at its root. Next.js only reads env files beside the app, so the
 * public values are copied in from the root file here. Only `NEXT_PUBLIC_*` names are copied: the
 * web server has no use for the secrets in that file and must not hold them.
 */
try {
  const rootEnv = parseEnv(readFileSync(fileURLToPath(new URL("../../.env", import.meta.url)), "utf8"));
  for (const [name, value] of Object.entries(rootEnv)) {
    if (name.startsWith("NEXT_PUBLIC_") && value !== undefined && process.env[name] === undefined) {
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
  // The sea photographs never change under one name (a new picture gets a new version in its file
  // name), so browsers may keep them for good.
  headers: () =>
    Promise.resolve([
      {
        source: "/scene/:file*",
        headers: [{ key: "Cache-Control", value: "public, max-age=31536000, immutable" }],
      },
    ]),
};

export default config;
