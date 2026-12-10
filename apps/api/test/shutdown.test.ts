import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import type { App } from "../src/app.js";
import { testApp, VALID_ENV } from "./helpers.js";

const API_ROOT = fileURLToPath(new URL("..", import.meta.url));

let app: App | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

describe("graceful shutdown", () => {
  it("close_waits_for_in_flight_request", async () => {
    const built = await testApp();
    app = built.app;
    const events: string[] = [];
    let release: () => void = () => undefined;
    let entered: () => void = () => undefined;
    const inHandler = new Promise<void>((resolve) => (entered = resolve));

    app.get("/test/slow", async () => {
      entered();
      await new Promise<void>((resolve) => (release = resolve));
      events.push("handler finished");
      return { done: true };
    });
    await app.listen({ host: "127.0.0.1", port: 0 });
    const address = app.server.address();
    if (address === null || typeof address === "string") throw new Error("no port");
    const base = `http://127.0.0.1:${address.port}`;

    const request = fetch(`${base}/test/slow`).then(async (response) => {
      events.push(`response ${response.status}`);
      return response.json();
    });
    await inHandler;

    const closed = app.close().then(() => events.push("close resolved"));
    // Give close every chance to finish early, which it must not while the request is running.
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(events).toEqual([]);
    expect(built.poolEnded()).toBe(0);

    release();
    expect(await request).toEqual({ done: true });
    await closed;

    // The handler ran to its end and was answered in full; only then did the close finish.
    expect(events[0]).toBe("handler finished");
    expect(events).toContain("response 200");
    expect(events).toContain("close resolved");
    // The pool is ended once, by the close, after the request.
    expect(built.poolEnded()).toBe(1);

    // And nothing new is accepted afterwards.
    await expect(fetch(`${base}/healthz`)).rejects.toThrow();
  });

  it("stops on SIGTERM and exits 0", async () => {
    const child = spawn(process.execPath, ["--import", "tsx", "src/server.ts"], {
      cwd: API_ROOT,
      env: { PATH: process.env.PATH, ...VALID_ENV, API_PORT: "0" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
    const exited = new Promise<number | null>((resolve) => child.on("exit", (code) => resolve(code)));

    try {
      // The server is a new Node process that compiles the API's TypeScript before it listens. On the
      // CI runner that took 7 to 18 seconds, and more than 20 once while other processes were starting.
      await expect.poll(() => stdout, { timeout: 90_000, interval: 50 }).toContain("Server listening");
      const port = /Server listening at http:\/\/127\.0\.0\.1:(\d+)/.exec(stdout)?.[1];
      const health = await fetch(`http://127.0.0.1:${port}/healthz`);
      expect(health.status).toBe(200);

      child.kill("SIGTERM");
      expect(await exited).toBe(0);
      expect(stdout).toContain('"signal":"SIGTERM"');
      expect(stderr).toBe("");
    } finally {
      child.kill("SIGKILL");
    }
  }, 120_000);
});
