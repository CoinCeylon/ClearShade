/*
 * pnpm setup
 *
 * The local steps that do not need a person at the keyboard: check Node, install, start Docker,
 * migrate and seed. Filling passwords in .env, funding a faucet and connecting Lace are still
 * manual, and this says so instead of inventing them.
 */
import { copyFileSync, existsSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function fail(message) {
  console.error(message);
  process.exit(1);
}

function run(args) {
  const result = spawnSync("pnpm", args, { cwd: root, stdio: "inherit" });
  if (result.status !== 0) process.exit(result.status ?? 1);
}

const [major, minor] = process.versions.node.split(".").map(Number);
if (major !== 22 || minor < 12) {
  fail(
    `Node ${process.versions.node} is installed. ClearShade needs Node 22.12 or later, and not Node 23 or 24.`,
  );
}

const envFile = resolve(root, ".env");
if (!existsSync(envFile)) {
  copyFileSync(resolve(root, ".env.example"), envFile);
  fail(
    "Wrote .env from .env.example. Fill in the passwords named there (openssl rand -base64 24), then run pnpm setup again.",
  );
}

const required = ["POSTGRES_PASSWORD", "DATABASE_URL", "SESSION_SECRET"];
const missing = required.filter((name) => {
  const line = readFileSync(envFile, "utf8")
    .split("\n")
    .find((entry) => entry.startsWith(`${name}=`));
  const value = line?.slice(name.length + 1).trim() ?? "";
  return value === "" || value.includes("<") || value.includes(">");
});
if (missing.length > 0) {
  fail(`Fill in ${missing.join(", ")} in .env, then run pnpm setup again.`);
}

run(["install"]);
run(["infra:up"]);
run(["--filter", "@clearshade/api", "db:migrate"]);
run(["--filter", "@clearshade/api", "db:seed"]);
console.log(
  "Local database is migrated and seeded. Next: pnpm dev, and the setup guide for the test networks.",
);
