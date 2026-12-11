import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

/*
 * The three banks on one machine (#40), as files: the Compose services, the image and the
 * `banks` command. Nothing is built or started here; `--dry-run` prints what would be run.
 */

const file = (path: string) => readFileSync(fileURLToPath(new URL(`../../${path}`, import.meta.url)), "utf8");
const compose = file("infra/docker-compose.banks.yml");
const dockerfile = file("infra/bank-node.Dockerfile");
const dockerignore = file(".dockerignore").split("\n");
const banksScript = fileURLToPath(new URL("../banks.mjs", import.meta.url));

/** The text of one service: from its name to the next top-level or service-level key. */
function service(name: string): string {
  const start = compose.indexOf(`\n  ${name}:`);
  expect(start, name).toBeGreaterThan(-1);
  const rest = compose.slice(start + 1);
  const end = rest.slice(1).search(/\n {0,2}[a-z]/);
  return end === -1 ? rest : rest.slice(0, end + 1);
}

// Starts a Node.js process: about 60 ms here, and the CI runner is 6 to 20 times slower.
const LIMIT_MS = 30_000;
const dryRun = (command: string) => {
  const result = spawnSync(process.execPath, [banksScript, command, "--dry-run"], { encoding: "utf8" });
  expect(result.status, result.stderr).toBe(0);
  return result.stdout.trim().split("\n");
};

describe("infra/docker-compose.banks.yml", () => {
  const BANKS = [
    { name: "bank-a", port: 4101, database: "bank_a", password: "BANK_A_DB_PASSWORD" },
    { name: "bank-b", port: 4102, database: "bank_b", password: "BANK_B_DB_PASSWORD" },
    { name: "bank-c", port: 4103, database: "bank_c", password: "BANK_C_DB_PASSWORD" },
  ];

  it("bank_images_are_pinned", () => {
    const images = [...compose.matchAll(/^\s*image:\s*["']?([^"'\s#]+)/gm)].map((match) => match[1] ?? "");
    expect(images).toEqual(["clearshade/bank-node:0.1.0"]);
  });

  it.each(BANKS)("$name has its own port, database, env file, keys and volume", (bank) => {
    const text = service(bank.name);
    // On this machine only.
    expect(text).toContain(`ports: ["127.0.0.1:${bank.port}:${bank.port}"]`);
    expect(text).toContain(`PORT: "${bank.port}"`);
    expect(text).toContain(`env_file: ../apps/bank-node/.env.${bank.name}`);
    expect(text).toContain(
      `DATABASE_URL: postgres://${bank.database}:\${${bank.password}:?set ${bank.password} in .env}@postgres:5432/${bank.database}`,
    );
    // Its keys read-only, and a named volume of its own for Midnight private state.
    expect(text).toContain(`- ../.keys/${bank.name}:/app/.keys/${bank.name}:ro`);
    expect(text).toContain(`- ${bank.name}-midnight:/app/.data/${bank.name}`);
    expect(compose).toMatch(new RegExp(`^  ${bank.name}-midnight: \\{\\}$`, "m"));
    // No other bank's keys, database or volume.
    for (const other of BANKS.filter((candidate) => candidate.name !== bank.name)) {
      expect(text).not.toContain(`.keys/${other.name}`);
      expect(text).not.toContain(`${other.name}-midnight`);
      expect(text).not.toContain(`/${other.database}`);
    }
  });

  it("gives all three the same profile, proof server, health check and start order", () => {
    const first = service("bank-a");
    expect(first).toContain('profiles: ["banks"]');
    // The proof server by its service name, never 127.0.0.1 and never a public address.
    expect(first).toContain("PROOF_SERVER_URL: http://proof-server:6300");
    expect(first).toContain("PROOF_SERVER_ALLOWED_HOSTS: proof-server");
    expect(first).toContain("/healthz");
    expect(first).toMatch(
      /depends_on:\n\s+postgres:\n\s+condition: service_healthy\n\s+proof-server:\n\s+condition: service_healthy/,
    );
    for (const name of ["bank-b", "bank-c"]) {
      expect(service(name)).toContain("<<: *bank\n");
      expect(service(name)).toContain("<<: *bank-environment\n");
    }
  });

  it("publishes no port beyond this machine and mounts every key read-only", () => {
    const ports = [...compose.matchAll(/^\s*ports:\s*\[(.*)\]/gm)].map((match) => match[1] ?? "");
    expect(ports).toHaveLength(3);
    for (const port of ports) expect(port).toMatch(/^"127\.0\.0\.1:\d+:\d+"$/);
    const keyMounts = compose.split("\n").filter((line) => /^\s*- \.\.\/\.keys\//.test(line));
    expect(keyMounts).toHaveLength(4);
    for (const mount of keyMounts) expect(mount).toMatch(/:ro$/);
    // No secret is written into the file itself.
    expect(compose).not.toMatch(/^\s*[A-Z_]*(SECRET|PASSWORD|API_KEY)[A-Z_]*:\s*\S/m);
  });
});

describe("infra/bank-node.Dockerfile", () => {
  it("is Node 22 slim at a pinned release, and runs as a user that is not root", () => {
    const from = [...dockerfile.matchAll(/^FROM (\S+)/gm)].map((match) => match[1]);
    expect(from.filter((image) => image !== "base")).toEqual(["node:22.23.5-slim", "node:22.23.5-slim"]);
    const lines = dockerfile.split("\n");
    const user = lines.findIndex((line) => line === "USER node");
    const command = lines.findIndex((line) => line.startsWith("CMD "));
    expect(user).toBeGreaterThan(-1);
    expect(command).toBeGreaterThan(user);
    expect(lines.slice(user + 1).some((line) => line.startsWith("USER "))).toBe(false);
    expect(dockerfile).toContain("/healthz");
  });

  it("holds the node, the console and the compiled contract, and copies no secret", () => {
    expect(dockerfile).toContain("prune @clearshade/bank-node @clearshade/bank-console --docker");
    expect(dockerfile).toContain("ENV CONSOLE_DIST=/app/apps/bank-console/dist");
    const copies = dockerfile.split("\n").filter((line) => /^(COPY|ADD) /.test(line));
    expect(copies.length).toBeGreaterThan(0);
    for (const line of copies) expect(line).not.toMatch(/\.keys|\.env|\.data/);
    expect(dockerfile).not.toMatch(/^(ARG|ENV) .*(KEY|SECRET|PASSWORD|SEED)/m);
    // The build context is the repository root: what is secret or local never enters it.
    for (const entry of [".keys", ".env", ".env.*", "**/.env.*", ".data", "**/*.seed", ".git"])
      expect(dockerignore, entry).toContain(entry);
  });
});

describe("scripts/banks.mjs", () => {
  it(
    "up starts the three services of the banks profile from both Compose files",
    () => {
      expect(dryRun("up")).toEqual([
        "docker compose -f infra/docker-compose.yml -f infra/docker-compose.banks.yml --env-file .env --profile banks up -d --build --wait bank-a bank-b bank-c",
      ]);
      expect(dryRun("down")).toEqual([
        "docker compose -f infra/docker-compose.yml -f infra/docker-compose.banks.yml --env-file .env --profile banks rm --stop --force bank-a bank-b bank-c",
      ]);
    },
    LIMIT_MS,
  );

  it(
    "dev runs three node processes, each with its own env file, after its migrations",
    () => {
      expect(dryRun("dev")).toEqual(
        ["a", "b", "c"].flatMap((bank) => [
          `node --env-file .env.bank-${bank} dist/cli/migrate.js`,
          `node --env-file .env.bank-${bank} dist/server.js`,
        ]),
      );
    },
    LIMIT_MS,
  );

  it(
    "refuses a command it does not know",
    () => {
      const result = spawnSync(process.execPath, [banksScript, "destroy", "--dry-run"], { encoding: "utf8" });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('Unknown command "destroy"');
    },
    LIMIT_MS,
  );
});
