/*
 * pnpm --filter @clearshade/bank-node keys:init --bank a
 *
 * Creates SECRETS_DIR/one-time-root.seed for one bank. See keys/init.ts.
 */
import { initOneTimeRoot, KeysInitError } from "../keys/init.js";
import { bankEnv, failureCode, run, UsageError } from "./env.js";

async function main(): Promise<void> {
  const secretsDir = bankEnv(process.argv.slice(2)).SECRETS_DIR;
  if (!secretsDir) throw new UsageError("SECRETS_DIR is not set. Pass --bank a, b or c, or set it.");
  const path = await Promise.resolve(initOneTimeRoot({ secretsDir }));
  process.stdout.write(`Wrote ${path} (owner-only). Back it up with the bank's other keys.\n`);
}

run(main, (error) =>
  error instanceof UsageError || error instanceof KeysInitError
    ? error.message
    : `The root was not created: ${failureCode(error)}`,
);
