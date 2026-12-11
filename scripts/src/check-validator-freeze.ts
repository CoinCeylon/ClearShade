/*
 * pnpm check:validator-freeze [--network preprod|devnet] [--base <commit>]
 *
 * The validator freeze check (#26): every validator recorded in deployments/<network>.json must
 * still be what plutus.json gives, and nothing recorded may have changed since the base commit.
 * Until a validators-v* tag exists a breach is a warning; from then on it ends with status 1.
 * CI runs it in the `validator-freeze` job after `aiken build`, so plutus.json is what the
 * sources give. `--blueprint` and `--deployment` name other files.
 *
 * It reads two files and asks git for the tags and the base commit's file. No network, no keys.
 */
import { spawnSync } from "node:child_process";

import { ROOT } from "./lib/env.js";
import { runFreezeCheck } from "./lib/validator-freeze.js";

process.exitCode = runFreezeCheck(process.argv.slice(2), {
  out: (line) => console.log(line),
  err: (line) => console.error(line),
  git: (args) => {
    const result = spawnSync("git", args, { cwd: ROOT, encoding: "utf8" });
    return { status: result.error ? null : result.status, stdout: result.stdout };
  },
});
