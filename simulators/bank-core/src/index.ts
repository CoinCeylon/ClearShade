/*
 * @clearshade/sim-bank-core: the core-banking stub (issue #44).
 *
 *   pnpm sim:bank -- --bank bank-a --port 4201 [--persist]
 *
 * A demo tool: it stands for a bank's own system, on this machine only. It is not deployed anywhere.
 */
import { fileURLToPath } from "node:url";

import { buildBankCore } from "./app.js";
import { BankCoreConfigError, fileStore, loadBankCoreConfig } from "./config.js";

export { buildBankCore, tokenMatches, type BankCoreOptions, type LedgerStore } from "./app.js";
export {
  BankCoreConfigError,
  BANKS,
  DEFAULT_PORTS,
  fileStore,
  loadBankCoreConfig,
  tokenVariable,
} from "./config.js";

export async function main(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
  print: (line: string) => void,
): Promise<number> {
  let config;
  try {
    config = loadBankCoreConfig(argv, env);
  } catch (error) {
    if (!(error instanceof BankCoreConfigError)) throw error;
    // One line: the setting and what is wrong with it. Never a value.
    print(`sim:bank: ${error.message}`);
    return 1;
  }
  const dataFile = fileURLToPath(new URL(`../data/${config.bank}.json`, import.meta.url));
  const app = buildBankCore({
    bank: config.bank,
    token: config.token,
    log: print,
    ...(config.persist ? { store: fileStore(dataFile) } : {}),
  });
  await app.listen({ host: config.host, port: config.port });
  print(`${config.bank}: core-banking stub on http://${config.host}:${config.port} (ledger at /core/ledger)`);
  const stop = () => void app.close().then(() => process.exit(0));
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  return 0;
}

const invoked = process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1];
if (invoked) {
  main(process.argv.slice(2), process.env, (line) => console.log(line)).then(
    (code) => {
      if (code !== 0) process.exit(code);
    },
    (error: unknown) => {
      // The class of the failure only: a port in use, for one.
      console.error(`sim:bank: could not start (${error instanceof Error ? error.name : "error"})`);
      process.exit(1);
    },
  );
}
