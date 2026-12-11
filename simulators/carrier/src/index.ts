/*
 * @clearshade/sim-carrier: a carrier's back-office system, as far as the demo needs one (issue #44).
 * See cli.ts for the command line, and simulators/README.md for how to run it.
 *
 * A demo tool: test networks only, fictional bills, and nothing that is deployed anywhere.
 */
import { fileURLToPath } from "node:url";

import { run } from "./cli.js";

export { BILLS_FILE, BillsError, CARRIER_FOLDER, loadBills, readPdf, type Bill } from "./bills.js";
export { explorerLink, run, type CliDeps } from "./cli.js";
export { CarrierConfigError, loadCarrierConfig, type CarrierConfig } from "./config.js";
export {
  createPlatform,
  describe,
  FINAL_STATUSES,
  followTransaction,
  idempotencyKeyFor,
  PlatformRefusal,
  PlatformUnreachable,
  POLL_EVERY_MS,
  POLL_TIMEOUT_MS,
  titleRequest,
  type Fetch,
} from "./platform.js";

const invoked = process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1];
if (invoked) {
  run(process.argv.slice(2), process.env, { print: (line) => console.log(line) }).then(
    (code) => process.exit(code),
    (error: unknown) => {
      // Nothing that was not foreseen is printed in full: an error can hold a header.
      console.error(`sim:carrier: stopped (${error instanceof Error ? error.name : "error"})`);
      process.exit(1);
    },
  );
}
