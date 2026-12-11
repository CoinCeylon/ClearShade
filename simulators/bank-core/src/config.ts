/*
 * The stub's settings: which bank, which port, and that bank's token.
 *
 *   pnpm sim:bank -- --bank bank-a --port 4201
 *
 * The token comes from the environment (`simulators/.env`, which git ignores): `BANK_CORE_TOKEN_BANK_A`
 * for Bank A, or `BANK_CORE_TOKEN` when one stub runs alone. It is never printed: a message here
 * names the setting and says what is wrong with it.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import { CoreLedgerEntry } from "@clearshade/shared";
import { z } from "zod";

import type { LedgerStore } from "./app.js";

export const BANKS = ["bank-a", "bank-b", "bank-c"] as const;
export type Bank = (typeof BANKS)[number];
export const DEFAULT_PORTS: Record<Bank, number> = { "bank-a": 4201, "bank-b": 4202, "bank-c": 4203 };

/** A token worth the name: 24 characters or more, of a URL-safe alphabet. */
const Token = z.string().regex(/^[A-Za-z0-9._~+/=-]{24,256}$/);

export class BankCoreConfigError extends Error {
  override readonly name = "BankCoreConfigError";
}

export type BankCoreConfig = { bank: Bank; port: number; host: string; token: string; persist: boolean };

export const tokenVariable = (bank: Bank) => `BANK_CORE_TOKEN_${bank.toUpperCase().replace("-", "_")}`;

/** The value of `--name value` or `--name=value`, or undefined. */
function flag(argv: readonly string[], name: string): string | undefined {
  const index = argv.indexOf(`--${name}`);
  if (index >= 0) return argv[index + 1];
  return argv.find((argument) => argument.startsWith(`--${name}=`))?.slice(name.length + 3);
}

export function loadBankCoreConfig(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
): BankCoreConfig {
  const bank = flag(argv, "bank");
  if (bank === undefined || !(BANKS as readonly string[]).includes(bank))
    throw new BankCoreConfigError(`--bank must be one of ${BANKS.join(", ")}`);
  const portText = flag(argv, "port");
  const port = portText === undefined ? DEFAULT_PORTS[bank as Bank] : Number(portText);
  if (!Number.isInteger(port) || port < 1024 || port > 65535)
    throw new BankCoreConfigError("--port must be a whole number from 1024 to 65535");

  const variable = tokenVariable(bank as Bank);
  const token = env[variable]?.trim() || env.BANK_CORE_TOKEN?.trim() || "";
  if (token === "")
    throw new BankCoreConfigError(`${variable} (or BANK_CORE_TOKEN) is not set: see simulators/.env.example`);
  if (!Token.safeParse(token).success)
    throw new BankCoreConfigError(`${variable} must be 24 or more letters, digits or . _ ~ + / = -`);
  if (/^(x+|change-?me.*|<.*>)$/i.test(token) || new Set(token).size < 8)
    throw new BankCoreConfigError(`${variable} is a placeholder: put a random value in simulators/.env`);

  return {
    bank: bank as Bank,
    port,
    // This machine only: the stub holds amounts, and is for one bank's node.
    host: "127.0.0.1",
    token,
    persist: argv.includes("--persist"),
  };
}

/** The ledger in a JSON file (`simulators/bank-core/data/<bank>.json`, which git ignores). */
export function fileStore(path: string): LedgerStore {
  return {
    load() {
      let text: string;
      try {
        text = readFileSync(path, "utf8");
      } catch {
        return [];
      }
      return z.array(CoreLedgerEntry).parse(JSON.parse(text));
    },
    save(entries) {
      mkdirSync(dirname(path), { recursive: true });
      // Written whole and then moved into place: a stop half-way leaves the old file.
      writeFileSync(`${path}.tmp`, `${JSON.stringify(entries, null, 2)}\n`, { mode: 0o600 });
      renameSync(`${path}.tmp`, path);
    },
  };
}
