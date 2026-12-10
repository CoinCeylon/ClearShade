import { relative } from "node:path";
import { parseArgs } from "node:util";

import { loadEnv, ROOT, run } from "./lib/env.js";
import { hasSeed, PARTIES, type Party, parseParty, readSeed, writeNewSeed } from "./lib/midnight-seed.js";

/*
 * pnpm midnight:wallet <command> (#11). Test networks only; a seed is never printed.
 *
 *   new --party <party>                                  write a new random seed for one party
 *   info [--party <p>]...                                sync wallets, print address and balances
 *   register-dust [--party <p>]...                       register tNIGHT for DUST generation
 *   send --from <p> --to <p> [--to <p>]... --night <n>   send <n> tNIGHT to each --to, in one transaction
 *
 * Every network command takes --network undeployed|preview. Without --party, info and
 * register-dust take every party that has a seed. Several wallets sync at the same time: a new
 * wallet's first sync on Preview takes about 18 minutes, mostly its DUST history, so doing them
 * one by one would take over an hour.
 *
 * The faucet gives one request a day, so the usual way to fund all four is: fund consortium,
 * register it, send each bank a share in one transaction, then register everything again.
 */

const USAGE = [
  "usage: pnpm midnight:wallet <command> [--network undeployed|preview]",
  "  new --party <party>",
  "  info [--party <party>]...",
  "  register-dust [--party <party>]...",
  "  send --from <party> --to <party> [--to <party>]... --night <amount for each>",
  `  parties: ${PARTIES.join(", ")}`,
].join("\n");

function parse() {
  const { positionals, values } = parseArgs({
    args: process.argv.slice(2).filter((arg) => arg !== "--"),
    options: {
      party: { type: "string", multiple: true },
      network: { type: "string" },
      from: { type: "string" },
      to: { type: "string", multiple: true },
      night: { type: "string" },
    },
    strict: true,
    allowPositionals: true,
  });
  if (positionals.length !== 1) throw new Error(USAGE);
  return { command: positionals[0], ...values };
}

/** The named parties, without repeats, or every party that has a seed. */
function partiesFrom(options: string[] | undefined): Party[] {
  const parties = options?.length
    ? [...new Set(options.map(parseParty))]
    : PARTIES.filter((party) => hasSeed(party));
  if (parties.length === 0)
    throw new Error("no Midnight seeds yet: run `pnpm midnight:wallet new --party bank-a`");
  return parties;
}

/**
 * Runs `task` for every party at the same time and prints each party's report as one block when
 * it finishes. A party that fails does not stop the others; the run fails at the end.
 */
async function forEachParty(parties: Party[], task: (party: Party) => Promise<string[]>): Promise<void> {
  const results = await Promise.allSettled(
    parties.map(async (party, index) => {
      // Space the starts out: several wallets opening their node connections at the same moment
      // can make Preview's node refuse some of them.
      await new Promise((resolve) => setTimeout(resolve, index * 5_000));
      const lines = await task(party);
      console.log(`\n${party}\n${lines.map((line) => `  ${line}`).join("\n")}`);
    }),
  );
  const failed = results.flatMap((result, index) =>
    result.status === "rejected"
      ? [
          `${parties[index]}: ${result.reason instanceof Error ? result.reason.message : String(result.reason)}`,
        ]
      : [],
  );
  if (failed.length > 0) throw new Error(`failed:\n  ${failed.join("\n  ")}`);
}

function newSeed(party: Party): void {
  const path = writeNewSeed(party);
  console.log(`Wrote a new Midnight seed for ${party} to ${relative(ROOT, path)} (mode 0600, git-ignored).`);
  console.log(`Next: pnpm midnight:wallet info --network preview --party ${party}`);
}

async function info(partyOptions: string[] | undefined, networkOption: string | undefined): Promise<void> {
  const wallet = await import("./lib/midnight-wallet.js");
  const network = wallet.parseMidnightNetwork(networkOption);
  const config = wallet.networkConfig(network);
  const minimum = wallet.minimumDust();
  const parties = partiesFrom(partyOptions);
  console.log(
    `Midnight ${network}: indexer ${new URL(config.indexer).host}, syncing ${parties.join(", ")} in parallel`,
  );

  await forEachParty(parties, async (party) => {
    const started = Date.now();
    const { wallet: opened, state } = await wallet.openAndSync(party, readSeed(party), config);
    try {
      const night = wallet.nightOf(state);
      const dust = state.dust.balance(new Date());
      const unregistered = wallet.unregisteredNight(state).length;
      let status = "ready: holds tNIGHT and enough DUST to transact";
      if (night === 0n)
        status = config.faucet
          ? `no tNIGHT: fund it at ${config.faucet} or send some from another wallet`
          : "no tNIGHT";
      else if (unregistered > 0)
        status = `${unregistered} tNIGHT output(s) not generating DUST: run register-dust --party ${party}`;
      else if (dust < minimum)
        status = `generating DUST; ready at ${wallet.formatDust(minimum)} (enough for a contract deploy)`;
      return [
        `address  ${opened.address}`,
        `tNIGHT   ${wallet.formatNight(night)}`,
        `DUST     ${wallet.formatDust(dust)}`,
        `synced   in ${((Date.now() - started) / 1000).toFixed(1)} s`,
        `status   ${status}`,
      ];
    } finally {
      await opened.facade.stop();
    }
  });
}

async function registerDust(
  partyOptions: string[] | undefined,
  networkOption: string | undefined,
): Promise<void> {
  const wallet = await import("./lib/midnight-wallet.js");
  const network = wallet.parseMidnightNetwork(networkOption);
  const config = wallet.networkConfig(network);
  const parties = partiesFrom(partyOptions);
  console.log(`Midnight ${network}: registering ${parties.join(", ")} in parallel`);

  await forEachParty(parties, async (party) => {
    const { wallet: opened, state } = await wallet.openAndSync(party, readSeed(party), config);
    try {
      if (wallet.nightOf(state) === 0n) return ["no tNIGHT yet: nothing to register"];
      const registered = await wallet.registerForDust(opened);
      if (!registered) return ["every tNIGHT output is already registered. Nothing submitted."];
      await opened.save();
      return [
        `registered ${registered.outputs} tNIGHT output(s) for DUST generation: tx ${registered.txId}`,
        `at ${new Date().toISOString()}. DUST accrues from now; check it with info.`,
      ];
    } finally {
      await opened.facade.stop();
    }
  });
}

async function send(
  fromOption: string | undefined,
  toOptions: string[] | undefined,
  nightOption: string | undefined,
  networkOption: string | undefined,
): Promise<void> {
  const from = parseParty(fromOption);
  if (!toOptions?.length) throw new Error("--to is required, once per receiving party");
  const receivers = [...new Set(toOptions.map(parseParty))];
  if (receivers.includes(from)) throw new Error("--from cannot also be a --to");
  if (nightOption === undefined) throw new Error("--night is required: the tNIGHT to send to each --to");

  const wallet = await import("./lib/midnight-wallet.js");
  const stars = wallet.parseNight(nightOption);
  const total = stars * BigInt(receivers.length);
  const network = wallet.parseMidnightNetwork(networkOption);
  const config = wallet.networkConfig(network);
  // Receivers are named by party, and their addresses come from their own seeds: tNIGHT only ever
  // moves between our own four wallets. None of them needs to sync for this.
  const payments = await Promise.all(
    receivers.map(async (party) => ({
      party,
      to: await wallet.addressOfSeed(readSeed(party), config),
      stars,
    })),
  );

  const { wallet: opened, state } = await wallet.openAndSync(from, readSeed(from), config);
  try {
    const night = wallet.nightOf(state);
    if (night < total)
      throw new Error(
        `${from} holds ${wallet.formatNight(night)} tNIGHT, less than the ${wallet.formatNight(total)} to send`,
      );
    if (state.dust.balance(new Date()) === 0n)
      throw new Error(`${from} has no DUST to pay the fee yet: register it, then wait a minute`);
    console.log(`Sending ${wallet.formatNight(stars)} tNIGHT to each, on ${network}, in one transaction`);
    console.log(`  from ${from}  ${opened.address}`);
    for (const payment of payments) console.log(`  to   ${payment.party}  ${payment.to}`);
    const txId = await wallet.sendNight(opened, payments, network);
    console.log(`Submitted: tx ${txId}`);
    console.log(
      `Next: pnpm midnight:wallet register-dust --network ${network}  (registers all four in parallel, including ${from}'s change)`,
    );
  } finally {
    await opened.facade.stop();
  }
}

// If every connection closes while a sync is still waiting, Node would exit quietly with code 0.
// Make that a visible failure instead.
let finished = false;
process.on("beforeExit", () => {
  if (finished || process.exitCode) return;
  console.error("\nStopped before finishing: the connection to the Midnight network closed. Run it again.");
  process.exitCode = 1;
});

run(async () => {
  await main();
  finished = true;
});

async function main(): Promise<void> {
  loadEnv();
  const options = parse();
  switch (options.command) {
    case "new": {
      if (options.party?.length !== 1) throw new Error("new takes exactly one --party");
      return newSeed(parseParty(options.party[0]));
    }
    case "info":
      return info(options.party, options.network);
    case "register-dust":
      return registerDust(options.party, options.network);
    case "send":
      return send(options.from, options.to, options.night, options.network);
    default:
      throw new Error(USAGE);
  }
}
