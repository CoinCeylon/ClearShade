#!/usr/bin/env node
// The three bank nodes on one machine (#40): node scripts/banks.mjs <up|down|status|logs|dev> [--dry-run]
//
//   up      builds the one image and starts bank-a, bank-b and bank-c with Docker Compose
//           (profile "banks"), after `pnpm infra:up`. Each is on 127.0.0.1: 4101, 4102, 4103.
//   down    stops and removes the three; their volumes (Midnight private state) are kept.
//   status  docker compose ps for the three.
//   logs    their last 200 lines.
//   dev     without Docker: three processes, each `node --env-file=.env.bank-<x> dist/server.js`
//           in apps/bank-node, after the migrations of its own database.
//
// --dry-run prints what would be run and runs nothing.
// Each bank needs its env file (apps/bank-node/.env.bank-<x>) and its keys (.keys/bank-<x>/):
// `pnpm onboard:bank --bank <x>` says what is missing. Neither is read or printed here.
import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const node = join(root, "apps", "bank-node");
const BANKS = ["a", "b", "c"];
const SERVICES = BANKS.map((bank) => `bank-${bank}`);
const COMPOSE = [
  "compose",
  "-f",
  join("infra", "docker-compose.yml"),
  "-f",
  join("infra", "docker-compose.banks.yml"),
  "--env-file",
  ".env",
  "--profile",
  "banks",
];

const [command = "status", ...flags] = process.argv.slice(2);
const dryRun = flags.includes("--dry-run");

/** Stops with what to do when a file a bank needs is not there. Only names are printed. */
function need(path, hint) {
  if (dryRun || existsSync(join(root, path))) return;
  console.error(`Missing ${path}. ${hint}`);
  process.exit(1);
}

function needEnvFiles() {
  for (const bank of BANKS)
    need(
      join("apps", "bank-node", `.env.bank-${bank}`),
      "Copy apps/bank-node/.env.example and set the bank's ID, name, port, database and folders.",
    );
}

function docker(args) {
  if (dryRun) {
    console.log(["docker", ...COMPOSE, ...args].join(" "));
    return;
  }
  const result = spawnSync("docker", [...COMPOSE, ...args], { stdio: "inherit", cwd: root });
  if (result.status !== 0) {
    console.error(`docker compose ${args.join(" ")} failed (exit ${result.status ?? "signal"}).`);
    process.exit(result.status ?? 1);
  }
}

/** The three nodes as plain processes. A node that stops ends the other two as well. */
function dev() {
  needEnvFiles();
  need(
    join("apps", "bank-node", "dist", "server.js"),
    "Run: pnpm turbo run build --filter=@clearshade/bank-node",
  );
  const plan = BANKS.map((bank) => ({
    bank,
    migrate: ["--env-file", `.env.bank-${bank}`, join("dist", "cli", "migrate.js")],
    serve: ["--env-file", `.env.bank-${bank}`, join("dist", "server.js")],
  }));
  if (dryRun) {
    for (const { migrate, serve } of plan) {
      console.log(["node", ...migrate].join(" "));
      console.log(["node", ...serve].join(" "));
    }
    return;
  }
  for (const { bank, migrate } of plan) {
    const migrated = spawnSync(process.execPath, migrate, { stdio: "inherit", cwd: node });
    if (migrated.status !== 0) {
      console.error(`The migrations of bank-${bank} failed (exit ${migrated.status ?? "signal"}).`);
      process.exit(migrated.status ?? 1);
    }
  }
  const children = plan.map(({ serve }) => spawn(process.execPath, serve, { stdio: "inherit", cwd: node }));
  let stopping = false;
  const stop = (code) => {
    if (stopping) return;
    stopping = true;
    for (const child of children) child.kill("SIGTERM");
    process.exitCode = code;
  };
  for (const child of children) child.on("exit", (code) => stop(code ?? 1));
  process.on("SIGINT", () => stop(0));
  process.on("SIGTERM", () => stop(0));
}

switch (command) {
  case "up":
    need(".env", "Run: cp .env.example .env, then fill in the database passwords (docs/SETUP.md).");
    needEnvFiles();
    docker(["up", "-d", "--build", "--wait", ...SERVICES]);
    break;
  case "down":
    docker(["rm", "--stop", "--force", ...SERVICES]);
    break;
  case "status":
    docker(["ps", ...SERVICES]);
    break;
  case "logs":
    docker(["logs", "--tail", "200", ...SERVICES]);
    break;
  case "dev":
    dev();
    break;
  default:
    console.error(`Unknown command "${command}". Use up, down, status, logs or dev.`);
    process.exit(1);
}
