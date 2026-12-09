#!/usr/bin/env node
// Local infrastructure helper: node scripts/infra.mjs <up|down|reset|status|logs|cardano-local> [--yes]
// Runs `docker compose -f infra/docker-compose.yml --env-file .env ...` from the repository root.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const composeFile = join(root, "infra", "docker-compose.yml");
const envFile = join(root, ".env");
const TIMEOUT_MS = 180_000;

const [command = "status", ...flags] = process.argv.slice(2);
const yes = flags.includes("--yes");

function compose(args, { allowFail = false, profile } = {}) {
  const full = ["compose", "-f", composeFile, "--env-file", envFile];
  if (profile) full.push("--profile", profile);
  const result = spawnSync("docker", [...full, ...args], { stdio: "inherit", cwd: root });
  if (result.status !== 0 && !allowFail) {
    console.error(`docker compose ${args.join(" ")} failed (exit ${result.status ?? "signal"}).`);
    process.exit(result.status ?? 1);
  }
  return result.status ?? 1;
}

async function post(url, body) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

// Host-side checks; the containers' own healthchecks cover start-up order.
const checks = {
  postgres: async () => {
    const r = spawnSync(
      "docker",
      [
        "compose",
        "-f",
        composeFile,
        "--env-file",
        envFile,
        "exec",
        "-T",
        "postgres",
        "pg_isready",
        "-U",
        "postgres",
        "-d",
        "clearshade",
      ],
      { cwd: root },
    );
    if (r.status !== 0) throw new Error("pg_isready failed");
  },
  "proof-server": async () => {
    // Any HTTP answer means the server is up; it only listens on 127.0.0.1:6300.
    await fetch("http://127.0.0.1:6300/", { signal: AbortSignal.timeout(5000) });
  },
  "midnight-node": async () => {
    const r = await post("http://127.0.0.1:9944", {
      id: 1,
      jsonrpc: "2.0",
      method: "system_health",
      params: [],
    });
    if (!r.result) throw new Error("no system_health result");
  },
  "midnight-indexer": async () => {
    const r = await post("http://127.0.0.1:8088/api/v4/graphql", { query: "{ __typename }" });
    if (!r.data?.__typename) throw new Error("no GraphQL answer");
  },
};

async function poll() {
  const deadline = Date.now() + TIMEOUT_MS;
  const pending = new Map(Object.entries(checks));
  let lastError = {};
  while (pending.size > 0 && Date.now() < deadline) {
    for (const [name, check] of pending) {
      try {
        await check();
        console.log(`ok    ${name}`);
        pending.delete(name);
      } catch (err) {
        lastError[name] = err instanceof Error ? err.message : String(err);
      }
    }
    if (pending.size > 0) await new Promise((r) => setTimeout(r, 3000));
  }
  for (const name of pending.keys())
    console.error(`FAIL  ${name} did not come up within ${TIMEOUT_MS / 1000}s (${lastError[name]})`);
  return pending.size === 0;
}

async function confirm(question) {
  if (yes) return true;
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await rl.question(`${question} [y/N] `);
  rl.close();
  return /^y(es)?$/i.test(answer.trim());
}

if (!existsSync(envFile)) {
  console.error(
    "No .env file. Run: cp .env.example .env, then fill in the database passwords (docs/SETUP.md).",
  );
  process.exit(1);
}

switch (command) {
  case "up":
    compose(["up", "-d", "--wait"]);
    process.exit((await poll()) ? 0 : 1);
    break;
  case "down":
    compose(["--profile", "cardano-local", "down", "--remove-orphans"]);
    break;
  case "reset":
    if (!(await confirm("This deletes all local databases and the local Midnight chain. Continue?"))) {
      console.log("Cancelled.");
      process.exit(1);
    }
    compose(["--profile", "cardano-local", "down", "-v", "--remove-orphans"]);
    compose(["up", "-d", "--wait"]);
    process.exit((await poll()) ? 0 : 1);
    break;
  case "status":
    compose(["ps"], { allowFail: true });
    process.exit((await poll()) ? 0 : 1);
    break;
  case "logs":
    compose(["logs", "--tail", "200", ...flags.filter((f) => f !== "--yes")], { allowFail: true });
    break;
  case "cardano-local":
    // Yaci DevKit 0.12.0: start the containers, then create and start a local devnet node.
    compose(["up", "-d", "yaci-cli", "yaci-viewer"], { profile: "cardano-local" });
    compose(["exec", "yaci-cli", "/app/yaci-cli.sh", "create-node", "-o", "--start"], {
      profile: "cardano-local",
    });
    break;
  default:
    console.error(`Unknown command "${command}". Use up, down, reset, status, logs or cardano-local.`);
    process.exit(1);
}
