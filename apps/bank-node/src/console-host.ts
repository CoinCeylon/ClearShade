/*
 * The console host: how a bank node serves the officer's console from its own origin.
 *
 * The console is a static React app (apps/bank-console), built once and served by every bank node.
 * Serving it here, and not from the platform, is what keeps loan data away from code the platform
 * serves (DESIGN §4.2, threat T24). This file adds four things to a Fastify server:
 *
 *   - the security headers, with a Content-Security-Policy that lets the page load code and data
 *     from this node only;
 *   - the built files;
 *   - `index.html` for every page address, so a reload of `/claims` returns the app;
 *   - `GET /api/config`, the only thing that differs between banks: name, theme and roles.
 *
 * It holds no state and starts no server. The node (#30) calls `registerConsoleHost` once.
 */
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { ServerResponse } from "node:http";
import { join, resolve } from "node:path";

import helmet from "@fastify/helmet";
import fastifyStatic from "@fastify/static";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";

/** The three looks the console has. The colours live in `packages/ui`; configuration only names one. */
export const CONSOLE_THEMES = ["bank-a", "bank-b", "bank-c"] as const;

/** What a bank does in the consortium, which decides the menu its officers see. */
export const BANK_ROLES = ["lender", "importer-bank"] as const;

const txTemplate = z
  .url({ protocol: /^https$/ })
  .refine((value) => value.includes("{hash}"), "must contain {hash}");

export const ConsoleConfigSchema = z.strictObject({
  bankId: z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/, "lower-case letters, digits and hyphens only"),
  displayName: z.string().trim().min(1).max(60),
  theme: z.enum(CONSOLE_THEMES),
  roles: z.array(z.enum(BANK_ROLES)).min(1),
  networks: z.strictObject({ cardano: z.literal("preprod"), midnight: z.literal("preview") }),
  explorers: z.strictObject({ cardanoTx: txTemplate, midnightTx: txTemplate }),
});
export type ConsoleConfig = z.infer<typeof ConsoleConfigSchema>;

const DEFAULT_CARDANO_TX = "https://preprod.cardanoscan.io/transaction/{hash}";
// The host is the Preview explorer named in the Midnight docs; the path is still to be confirmed
// against a real Preview transaction (the same note as in apps/web/lib/config.ts).
const DEFAULT_MIDNIGHT_TX = "https://preview.midnightexplorer.com/transactions/{hash}";

/**
 * Reads the console's configuration from the node's environment. Call it at start-up: a missing or
 * wrong value throws with the variable's name, so a node never serves a console it cannot describe.
 *
 * Everything returned is public. It is sent to the browser before anyone signs in.
 */
export function consoleConfigFromEnv(env: Record<string, string | undefined>): ConsoleConfig {
  const set = (name: string) => {
    const value = env[name]?.trim();
    return value ? value : undefined;
  };
  const parsed = ConsoleConfigSchema.safeParse({
    bankId: set("BANK_ID"),
    displayName: set("BANK_DISPLAY_NAME"),
    theme: set("BANK_THEME") ?? set("BANK_ID"),
    roles: set("BANK_ROLES")
      ?.split(",")
      .map((role) => role.trim())
      .filter(Boolean),
    networks: { cardano: "preprod", midnight: "preview" },
    explorers: {
      cardanoTx: set("CARDANO_TX_URL_TEMPLATE") ?? DEFAULT_CARDANO_TX,
      midnightTx: set("MIDNIGHT_TX_URL_TEMPLATE") ?? DEFAULT_MIDNIGHT_TX,
    },
  });
  if (parsed.success) return parsed.data;

  const NAMES: Record<string, string> = {
    bankId: "BANK_ID",
    displayName: "BANK_DISPLAY_NAME",
    theme: "BANK_THEME (or BANK_ID, which it follows)",
    roles: "BANK_ROLES",
    "explorers.cardanoTx": "CARDANO_TX_URL_TEMPLATE",
    "explorers.midnightTx": "MIDNIGHT_TX_URL_TEMPLATE",
  };
  const problems = parsed.error.issues.map((issue) => {
    const path = issue.path.join(".");
    const name = NAMES[path] ?? NAMES[String(issue.path[0])] ?? path;
    return `${name}: ${issue.message}`;
  });
  throw new Error(`The bank console is not configured. ${[...new Set(problems)].join("; ")}`);
}

/**
 * The text in the built `index.html` that stands for the nonce. The host replaces it in every
 * response. apps/bank-console/index.html carries the same text, and its build checks that it does.
 */
export const CSP_NONCE_PLACEHOLDER = "__CSP_NONCE__";

type WithNonce = ServerResponse & { consoleStyleNonce?: string };

/** A fresh nonce for this response, made once and remembered on the response. */
function styleNonce(response: ServerResponse): string {
  const holder = response as WithNonce;
  holder.consoleStyleNonce ??= randomBytes(18).toString("base64url");
  return holder.consoleStyleNonce;
}

const NOT_FOUND = { type: "about:blank", title: "Not found", status: 404 } as const;

/** An address of a page in the app, and not of a file or of the API. */
function isPageAddress(url: string): boolean {
  const path = url.split("?")[0] ?? "";
  if (path === "/api" || path.startsWith("/api/") || path.startsWith("/assets/")) return false;
  // A last segment with a dot is a file that is not there: answering it with the page would hide that.
  return !(path.split("/").pop() ?? "").includes(".");
}

export type ConsoleHostOptions = {
  config: ConsoleConfig;
  /** The folder made by `pnpm --filter @clearshade/bank-console build`. */
  consoleDist: string;
};

/**
 * Adds the console to a bank node's server.
 *
 * The host owns the server's not-found handler: an unknown page address returns the app, anything
 * else unknown returns a 404 problem document. Routes the node adds under `/api/` are found before
 * that handler is reached, so the node's own API needs nothing from this file.
 */
export async function registerConsoleHost(app: FastifyInstance, options: ConsoleHostOptions): Promise<void> {
  const config = ConsoleConfigSchema.parse(options.config);
  const root = resolve(options.consoleDist);

  let page: string;
  try {
    page = await readFile(join(root, "index.html"), "utf8");
  } catch {
    throw new Error(
      `The bank console has not been built: no index.html in ${root}. Run "pnpm --filter @clearshade/bank-console build" first.`,
    );
  }
  if (!page.includes(CSP_NONCE_PLACEHOLDER))
    throw new Error(`The console's index.html in ${root} has no ${CSP_NONCE_PLACEHOLDER} to replace.`);

  await app.register(helmet, {
    contentSecurityPolicy: {
      useDefaults: false,
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        // Dialogs lock page scrolling by adding a <style> element. Only one carrying this
        // response's nonce is accepted; there is no 'unsafe-inline'.
        styleSrc: ["'self'", (_request, response) => `'nonce-${styleNonce(response)}'`],
        imgSrc: ["'self'", "data:"],
        connectSrc: ["'self'"],
        fontSrc: ["'self'"],
        objectSrc: ["'none'"],
        baseUri: ["'none'"],
        formAction: ["'self'"],
        frameAncestors: ["'none'"],
      },
    },
  });

  // `index: false`: the page is never sent as a plain file, because it has to carry the nonce.
  await app.register(fastifyStatic, { root, prefix: "/", index: false });

  const sendPage = (_request: FastifyRequest, reply: FastifyReply) =>
    reply
      .header("cache-control", "no-store")
      .type("text/html; charset=utf-8")
      .send(page.replaceAll(CSP_NONCE_PLACEHOLDER, styleNonce(reply.raw)));

  app.get("/", sendPage);
  app.get("/index.html", sendPage);

  app.get("/api/config", (_request, reply) => reply.header("cache-control", "no-store").send(config));

  app.setNotFoundHandler((request, reply) =>
    request.method === "GET" && isPageAddress(request.url)
      ? sendPage(request, reply)
      : reply.code(404).type("application/problem+json").send(NOT_FOUND),
  );
}
