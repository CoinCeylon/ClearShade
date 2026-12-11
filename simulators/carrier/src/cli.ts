/*
 * The carrier simulator's command line (issue #44).
 *
 *   pnpm sim:carrier -- --bill CS-DOL-000123    issue one bill
 *   pnpm sim:carrier -- --all                   issue every bill in bills.json
 *   pnpm sim:carrier -- --bill … --dry-run      check the bill and print the request; send nothing
 *   pnpm sim:carrier -- --bill … --print-data   print the bill's `data` part as JSON, and nothing else
 *
 * It behaves as a carrier's own system would: the public API and its API key, and nothing else.
 * Run again for the same bill, it sends the same idempotency key, gets the first answer back and
 * issues nothing new.
 *
 * Exit codes: 0 every bill confirmed (or, with --dry-run, valid); 1 a setting, a bill or the
 * platform said no, or a transaction failed or expired; 2 a transaction was still on its way when
 * the five minutes were up (not a failure: run the same command again to keep watching).
 */
import { createHash } from "node:crypto";

import { BillsError, loadBills, readPdf, type Bill } from "./bills.js";
import { CarrierConfigError, loadCarrierConfig } from "./config.js";
import {
  createPlatform,
  followTransaction,
  PlatformRefusal,
  PlatformUnreachable,
  titleRequest,
  type Fetch,
} from "./platform.js";

export type CliDeps = {
  print: (line: string) => void;
  fetch?: Fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /** For tests: another bills.json and its folder. */
  billsFile?: string;
  folder?: string;
};

/** The value of `--name value` or `--name=value`, or undefined. */
function flag(argv: readonly string[], name: string): string | undefined {
  const index = argv.indexOf(`--${name}`);
  if (index >= 0) return argv[index + 1];
  return argv.find((argument) => argument.startsWith(`--${name}=`))?.slice(name.length + 3);
}

const USAGE = "usage: pnpm sim:carrier -- (--bill <blNumber> | --all) [--dry-run | --print-data]";

/** An explorer's page for a transaction: `<base>/transaction/<hash>`, as Cardanoscan has it. */
export const explorerLink = (explorerUrl: string, txHash: string) => `${explorerUrl}/transaction/${txHash}`;

export async function run(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
  deps: CliDeps,
): Promise<number> {
  const { print } = deps;
  const wanted = flag(argv, "bill");
  const all = argv.includes("--all");
  const dryRun = argv.includes("--dry-run");
  // For the curl fallback: the `data` part alone, to put in a file.
  const printData = argv.includes("--print-data");
  if ((wanted === undefined) === !all) {
    print(`sim:carrier: ${USAGE}`);
    return 1;
  }

  let config;
  let bills: Bill[];
  try {
    config = loadCarrierConfig(env);
    bills = loadBills({
      holderOrganisationId: config.holderOrganisationId,
      ...(deps.billsFile === undefined ? {} : { file: deps.billsFile }),
    });
  } catch (error) {
    if (!(error instanceof CarrierConfigError) && !(error instanceof BillsError)) throw error;
    // One line: which setting or which bill, and what is wrong with it. Never the key.
    print(`sim:carrier: ${error.message}`);
    return 1;
  }
  const selected = all ? bills : bills.filter((bill) => bill.request.blNumber === wanted);
  if (selected.length === 0) {
    print(
      `sim:carrier: no bill ${wanted ?? ""} in bills.json (it has ${bills.map((bill) => bill.request.blNumber).join(", ")})`,
    );
    return 1;
  }

  const platform = createPlatform({
    apiUrl: config.apiUrl,
    apiKey: config.apiKey,
    ...(deps.fetch === undefined ? {} : { fetch: deps.fetch }),
  });
  let worst = 0;
  for (const bill of selected) {
    const { blNumber } = bill.request;
    let pdf: Uint8Array;
    try {
      pdf = readPdf(bill, deps.folder);
    } catch (error) {
      if (!(error instanceof BillsError)) throw error;
      print(`sim:carrier: ${error.message}`);
      return 1;
    }

    if (printData) {
      print(JSON.stringify(bill.request, null, 2));
      continue;
    }
    if (dryRun) {
      const request = titleRequest(config, bill.request, pdf);
      print(`${blNumber}: valid. Nothing is sent (--dry-run). The request would be:`);
      print(`  ${request.method} ${request.url}`);
      // The header's scheme, and never the key itself.
      print("  Authorization: Bearer <SIM_CARRIER_API_KEY>");
      print(`  Idempotency-Key: ${request.headers["idempotency-key"] ?? ""}`);
      print(`  data: ${JSON.stringify(request.data)}`);
      print(
        `  document: ${bill.pdf} (${pdf.length} bytes, SHA-256 ${createHash("sha256").update(pdf).digest("hex")})`,
      );
      continue;
    }

    try {
      print(`${blNumber}: sending to the platform…`);
      const issued = await platform.issueTitle(bill.request, pdf);
      print(`${blNumber}: title ${issued.titleId}`);
      print(`${blNumber}: transaction ${issued.txHash}`);
      const followed = await followTransaction({
        get: () => platform.getTransaction(issued.transactionId),
        onStatus: (text) => print(`${blNumber}: ${text}`),
        ...(deps.sleep === undefined ? {} : { sleep: deps.sleep }),
        ...(deps.now === undefined ? {} : { now: deps.now }),
      });
      if (followed.outcome === "confirmed") {
        print(
          `${blNumber}: issued. ${explorerLink(config.explorerUrl, followed.transaction.txHash ?? issued.txHash)}`,
        );
      } else if (followed.outcome === "timeout") {
        print(
          `${blNumber}: still on its way after five minutes. Run the same command again to keep watching: it issues nothing new.`,
        );
        worst = Math.max(worst, 2);
      } else {
        print(`${blNumber}: not issued. Its transaction ${followed.outcome}.`);
        worst = Math.max(worst, 1);
      }
    } catch (error) {
      if (error instanceof PlatformRefusal) {
        // What the platform said, in its own words. A wrong key is a 401 here.
        const hint =
          error.status === 401
            ? " Check SIM_CARRIER_API_KEY in simulators/.env."
            : error.status === 403
              ? " The key's role or scopes do not allow this."
              : "";
        print(
          `${blNumber}: refused by the platform (${error.status}): ${error.title}${error.detail ? `. ${error.detail}` : ""}${hint}`,
        );
        return 1;
      }
      if (error instanceof PlatformUnreachable) {
        print(`${blNumber}: ${error.message}. Is the API running at SIM_API_URL?`);
        return 1;
      }
      throw error;
    }
  }
  return worst;
}
