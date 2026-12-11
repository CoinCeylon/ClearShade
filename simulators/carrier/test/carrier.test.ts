import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { docCommitment, fromHex, hex, TitleIssueRequest } from "@clearshade/shared";
import { describe, expect, it } from "vitest";

import { BILLS_FILE, BillsError, CARRIER_FOLDER, loadBills, readPdf } from "../src/bills.js";
import { explorerLink, run } from "../src/cli.js";
import { CarrierConfigError, loadCarrierConfig } from "../src/config.js";
import {
  createPlatform,
  describe as describeStatus,
  followTransaction,
  idempotencyKeyFor,
  PlatformRefusal,
  POLL_EVERY_MS,
  POLL_TIMEOUT_MS,
  type Fetch,
  type Transaction,
} from "../src/platform.js";

/*
 * The carrier simulator with a `fetch` that is a few lines below: nothing is sent anywhere.
 *
 * The API key is a fixed test value, made here from a counting pattern: a key to nothing. The
 * organisation ID, the title and the hashes are made up.
 */
const API_KEY = `cs_test_${"testonly".repeat(5)}abc`;
const HOLDER = "7d3f5c1e-8a2b-4e6f-9c0d-2b4a6c8e0f1a";
const ENV = {
  SIM_API_URL: "http://localhost:4000/",
  SIM_CARRIER_API_KEY: API_KEY,
  CARDANO_EXPLORER_URL: "https://preprod.cardanoscan.io",
  SIM_HOLDER_ORGANISATION_ID: HOLDER,
};
/** What the simulator sends as the idempotency key of the demo's bill: its number, and nothing secret. */
const FOR_THE_DEMO_BILL = "sim-carrier-CS-DOL-000123-v1";
const TITLE_ID = "5e".repeat(32);
const TX_HASH = "7a".repeat(32);
const TRANSACTION_ID = "0d4f6c1e-8a2b-4e6f-9c0d-2b4a6c8e0f1a";
const ISSUED = { titleId: TITLE_ID, transactionId: TRANSACTION_ID, txHash: TX_HASH };

type Seen = {
  method: string;
  url: string;
  headers: Record<string, string>;
  data?: unknown;
  document?: Uint8Array;
};

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": status < 400 ? "application/json" : "application/problem+json" },
  });
const transaction = (status: Transaction["status"], over: Partial<Transaction> = {}): Transaction => ({
  id: TRANSACTION_ID,
  status,
  txHash: TX_HASH,
  requiredSigners: [
    { role: "carrier", signed: status !== "built" },
    { role: "sponsor", signed: status !== "built" },
  ],
  ...over,
});

/** A platform that keeps what it was sent, and answers from a list of transaction statuses. */
function fakePlatform(options: { issue?: () => Response; statuses?: (Transaction | Error)[] } = {}) {
  const seen: Seen[] = [];
  const statuses = [...(options.statuses ?? [transaction("confirmed")])];
  const fetcher: Fetch = async (url, init) => {
    const headers = Object.fromEntries(Object.entries(init.headers as Record<string, string>));
    const entry: Seen = { method: init.method ?? "GET", url, headers };
    if (init.body instanceof FormData) {
      const data = init.body.get("data");
      const document = init.body.get("document");
      entry.data = typeof data === "string" ? (JSON.parse(data) as unknown) : data;
      if (document instanceof Blob) entry.document = new Uint8Array(await document.arrayBuffer());
    }
    seen.push(entry);
    if (entry.method === "POST") return options.issue?.() ?? json(202, ISSUED);
    const next = statuses.length > 1 ? statuses.shift() : statuses[0];
    if (next instanceof Error) throw next;
    return json(200, next);
  };
  return { fetcher, seen };
}

/** A clock that only moves when the simulator sleeps. */
function fakeTime() {
  let now = 0;
  const slept: number[] = [];
  return {
    now: () => now,
    sleep: (ms: number) => {
      slept.push(ms);
      now += ms;
      return Promise.resolve();
    },
    slept,
  };
}

async function runWith(
  argv: string[],
  platform = fakePlatform(),
  env: Record<string, string | undefined> = ENV,
) {
  const lines: string[] = [];
  const time = fakeTime();
  const code = await run(argv, env, {
    print: (line) => lines.push(line),
    fetch: platform.fetcher,
    sleep: time.sleep,
    now: time.now,
  });
  return { code, lines, text: lines.join("\n"), seen: platform.seen, slept: time.slept };
}

describe("bills.json", () => {
  it("every entry passes the platform's own schema, and has its PDF", () => {
    const bills = loadBills({ holderOrganisationId: HOLDER });
    expect(bills.length).toBeGreaterThan(0);
    for (const bill of bills) {
      expect(TitleIssueRequest.safeParse(bill.request).success, bill.request.blNumber).toBe(true);
      expect(bill.request.holderOrganisationId).toBe(HOLDER);
      expect(readPdf(bill).subarray(0, 5)).toEqual(Uint8Array.from(Buffer.from("%PDF-")));
    }
    expect(bills.map((bill) => bill.request.blNumber)).toContain("CS-DOL-000123");
    // The raw file is fictional data and nothing else: no holder, no key, no amount.
    const raw = readFileSync(BILLS_FILE, "utf8");
    expect(raw).not.toMatch(/holderOrganisationId|cs_test_|amount|price/i);
  });

  it("the PDF of CS-DOL-000123 is the bill of lading of the AI check's fixtures, byte for byte (rule R11)", () => {
    const [bill] = loadBills({ holderOrganisationId: HOLDER }).filter(
      (entry) => entry.request.blNumber === "CS-DOL-000123",
    );
    if (bill === undefined) throw new Error("no CS-DOL-000123");
    const ours = readPdf(bill);
    const fixture = new Uint8Array(
      readFileSync(join(CARRIER_FOLDER, "../../apps/worker/fixtures/pdf/bill-of-lading.pdf")),
    );
    expect(hex(createHash("sha256").update(ours).digest())).toBe(
      hex(createHash("sha256").update(fixture).digest()),
    );
    // The same file gives the same document commitment, whatever the salt.
    const salt = fromHex("02".repeat(32));
    const hashOf = (bytes: Uint8Array) => Uint8Array.from(createHash("sha256").update(bytes).digest());
    expect(hex(docCommitment(salt, hashOf(ours)))).toBe(hex(docCommitment(salt, hashOf(fixture))));
    // And the bill says what the PDF says: the vessel and voyage R11 compares.
    expect(bill.request).toMatchObject({ vessel: { name: "Demo Voyager" }, voyage: "048W" });
  });

  it("a bill that does not match the schema, or has no holder, stops the simulator at start with its name", () => {
    const folder = mkdtempSync(join(tmpdir(), "cs-sim-carrier-"));
    try {
      const [good] = JSON.parse(readFileSync(BILLS_FILE, "utf8")) as Record<string, unknown>[];
      const file = join(folder, "bills.json");
      const failure = (bills: unknown, holder: string | null = HOLDER) => {
        writeFileSync(file, JSON.stringify(bills));
        try {
          loadBills({ file, holderOrganisationId: holder ?? undefined });
          return "accepted";
        } catch (error) {
          expect(error).toBeInstanceOf(BillsError);
          return (error as Error).message;
        }
      };
      expect(failure([good])).toBe("accepted");
      expect(failure([{ ...good, containers: ["CSQU3054384"] }])).toMatch(/CS-DOL-000123.*containers/);
      expect(failure([{ ...good, portOfLoading: "COLOMBO" }])).toMatch(/portOfLoading/);
      expect(failure([{ ...good, amount: "48500.00" }])).toMatch(/does not match the platform's schema/);
      expect(failure([{ ...good, pdf: "../../.env" }])).toMatch(/pdf/);
      expect(failure([{ ...good, pdf: "/etc/passwd" }])).toMatch(/pdf/);
      expect(failure([good, good])).toMatch(/twice/);
      expect(failure([good], null)).toMatch(/names no holder: set SIM_HOLDER_ORGANISATION_ID/);
      expect(failure([])).toMatch(/must be a list/);
      expect(failure({ good })).toMatch(/must be a list/);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });
});

describe("the idempotency key", () => {
  it("is the same for every run of one bill, and differs between bills", () => {
    expect(idempotencyKeyFor("CS-DOL-000123")).toBe("sim-carrier-CS-DOL-000123-v1");
    expect(idempotencyKeyFor("CS-DOL-000123")).toBe(idempotencyKeyFor("CS-DOL-000123"));
    expect(idempotencyKeyFor(" CS-DOL-000123 ")).toBe("sim-carrier-CS-DOL-000123-v1");
    expect(idempotencyKeyFor("CS-DOL-000124")).not.toBe(idempotencyKeyFor("CS-DOL-000123"));
    // Printable ASCII only, as the platform's header takes it.
    expect(idempotencyKeyFor("DEMO 000/123")).toBe("sim-carrier-DEMO-000-123-v1");
  });

  it("is sent with the bill, so a second run gets the first answer and prints the same title", async () => {
    const platform = fakePlatform();
    const first = await runWith(["--bill", "CS-DOL-000123"], platform);
    const second = await runWith(["--bill", "CS-DOL-000123"], platform);
    expect(first.code).toBe(0);
    expect(second.code).toBe(0);
    const posts = platform.seen.filter((request) => request.method === "POST");
    expect(posts).toHaveLength(2);
    expect(posts.map((request) => request.headers["idempotency-key"])).toEqual([
      "sim-carrier-CS-DOL-000123-v1",
      "sim-carrier-CS-DOL-000123-v1",
    ]);
    // The same request, byte for byte: the platform's idempotency compares them.
    expect(posts[1]?.data).toEqual(posts[0]?.data);
    expect(posts[1]?.document).toEqual(posts[0]?.document);
    const titleLine = (lines: string[]) => lines.find((line) => line.includes("title "));
    expect(titleLine(second.lines)).toBe(`CS-DOL-000123: title ${TITLE_ID}`);
    expect(titleLine(second.lines)).toBe(titleLine(first.lines));
  });
});

describe("issuing a bill", () => {
  it("sends the bill as multipart, with the API key as a bearer token, and prints the title, the hash and the explorer link", async () => {
    const { code, lines, seen } = await runWith(["--bill", "CS-DOL-000123"]);
    expect(code).toBe(0);
    const [post, get] = seen;
    expect(post).toMatchObject({
      method: "POST",
      url: "http://localhost:4000/v1/titles",
      headers: { authorization: `Bearer ${API_KEY}`, "idempotency-key": FOR_THE_DEMO_BILL },
    });
    // No content type of its own: the multipart boundary is set with the body.
    expect(Object.keys(post?.headers ?? {}).sort()).toEqual(["accept", "authorization", "idempotency-key"]);
    expect(TitleIssueRequest.parse(post?.data)).toMatchObject({
      blNumber: "CS-DOL-000123",
      holderOrganisationId: HOLDER,
    });
    expect(
      Buffer.from(post?.document ?? [])
        .subarray(0, 5)
        .toString(),
    ).toBe("%PDF-");
    expect(get).toMatchObject({
      method: "GET",
      url: `http://localhost:4000/v1/transactions/${TRANSACTION_ID}`,
      headers: { authorization: `Bearer ${API_KEY}` },
    });
    expect(lines).toEqual([
      "CS-DOL-000123: sending to the platform…",
      `CS-DOL-000123: title ${TITLE_ID}`,
      `CS-DOL-000123: transaction ${TX_HASH}`,
      "CS-DOL-000123: confirmed",
      `CS-DOL-000123: issued. https://preprod.cardanoscan.io/transaction/${TX_HASH}`,
    ]);
    expect(explorerLink("https://preprod.cardanoscan.io", TX_HASH)).toBe(
      `https://preprod.cardanoscan.io/transaction/${TX_HASH}`,
    );
  });

  it("--all issues every bill; --dry-run and --print-data send nothing", async () => {
    const all = await runWith(["--all"]);
    expect(all.code).toBe(0);
    expect(all.seen.filter((request) => request.method === "POST")).toHaveLength(
      loadBills({ holderOrganisationId: HOLDER }).length,
    );

    const dry = await runWith(["--bill", "CS-DOL-000123", "--dry-run"]);
    expect(dry.code).toBe(0);
    expect(dry.seen).toEqual([]);
    expect(dry.text).toContain("POST http://localhost:4000/v1/titles");
    expect(dry.text).toContain(`Idempotency-Key: ${FOR_THE_DEMO_BILL}`);
    expect(dry.text).toContain("Authorization: Bearer <SIM_CARRIER_API_KEY>");
    expect(dry.text).not.toContain(API_KEY);

    const data = await runWith(["--bill", "CS-DOL-000123", "--print-data"]);
    expect(data.seen).toEqual([]);
    // The `data` part alone, for the curl fallback: it parses as the platform's request.
    expect(TitleIssueRequest.parse(JSON.parse(data.text)).blNumber).toBe("CS-DOL-000123");
  });

  it("says what it was asked wrongly, in one line", async () => {
    for (const argv of [[], ["--bill", "CS-DOL-000123", "--all"], ["--dry-run"]]) {
      const { code, lines, seen } = await runWith(argv);
      expect(code).toBe(1);
      expect(lines).toEqual([
        "sim:carrier: usage: pnpm sim:carrier -- (--bill <blNumber> | --all) [--dry-run | --print-data]",
      ]);
      expect(seen).toEqual([]);
    }
    const unknown = await runWith(["--bill", "CS-DOL-999999"]);
    expect(unknown.code).toBe(1);
    expect(unknown.lines).toEqual([
      "sim:carrier: no bill CS-DOL-999999 in bills.json (it has CS-DOL-000123)",
    ]);
  });
});

describe("following the transaction", () => {
  it.each(["confirmed", "failed", "expired"] as const)(
    "stops when it is %s, after telling each status once",
    async (final) => {
      const time = fakeTime();
      const told: string[] = [];
      const statuses = [
        transaction("built"),
        transaction("built"),
        transaction("signed"),
        transaction("submitted"),
        transaction(final),
      ];
      const followed = await followTransaction({
        get: () => Promise.resolve(statuses.shift() ?? transaction(final)),
        onStatus: (text) => told.push(text),
        sleep: time.sleep,
        now: time.now,
      });
      expect(followed.outcome).toBe(final);
      // Asked every five seconds: four waits before the fifth answer.
      expect(time.slept).toEqual([5000, 5000, 5000, 5000]);
      expect(told).toHaveLength(4);
      expect(told[0]).toBe("built, waiting for an approval or a signature: carrier, sponsor");
      expect(told.at(-1)).toBe(describeStatus(transaction(final)));
    },
  );

  it("gives up after five minutes, and says the transaction is still on its way: not that it failed", async () => {
    const time = fakeTime();
    let asked = 0;
    const followed = await followTransaction({
      get: () => {
        asked += 1;
        return Promise.resolve(transaction("built"));
      },
      sleep: time.sleep,
      now: time.now,
    });
    expect(followed).toEqual({ outcome: "timeout", transaction: transaction("built") });
    expect(POLL_EVERY_MS).toBe(5000);
    expect(POLL_TIMEOUT_MS).toBe(300_000);
    // Every five seconds for five minutes, and never past them.
    expect(asked).toBe(61);
    expect(time.now()).toBe(300_000);

    const waiting = await runWith(
      ["--bill", "CS-DOL-000123"],
      fakePlatform({ statuses: [transaction("built")] }),
    );
    expect(waiting.code).toBe(2);
    expect(waiting.lines.slice(3)).toEqual([
      "CS-DOL-000123: built, waiting for an approval or a signature: carrier, sponsor",
      "CS-DOL-000123: still on its way after five minutes. Run the same command again to keep watching: it issues nothing new.",
    ]);
    expect(waiting.text).not.toMatch(/fail|error/i);
  });

  it("a transaction that failed or expired is said so, with exit code 1", async () => {
    const failed = await runWith(
      ["--bill", "CS-DOL-000123"],
      fakePlatform({
        statuses: [transaction("failed", { error: { title: "The node refused the transaction" } })],
      }),
    );
    expect(failed.code).toBe(1);
    expect(failed.lines.slice(-2)).toEqual([
      "CS-DOL-000123: failed: The node refused the transaction",
      "CS-DOL-000123: not issued. Its transaction failed.",
    ]);
    const expired = await runWith(
      ["--bill", "CS-DOL-000123"],
      fakePlatform({ statuses: [transaction("expired")] }),
    );
    expect(expired.code).toBe(1);
    expect(expired.lines.at(-1)).toBe("CS-DOL-000123: not issued. Its transaction expired.");
  });

  it("asks again when the platform does not answer for a moment, and stops at once when it refuses", async () => {
    const flaky = await runWith(
      ["--bill", "CS-DOL-000123"],
      fakePlatform({
        statuses: [new TypeError("fetch failed"), transaction("submitted"), transaction("confirmed")],
      }),
    );
    expect(flaky.code).toBe(0);
    expect(flaky.slept).toEqual([5000, 5000]);

    const time = fakeTime();
    await expect(
      followTransaction({
        get: () => Promise.reject(new PlatformRefusal(404, "Not found", undefined)),
        sleep: time.sleep,
        now: time.now,
      }),
    ).rejects.toBeInstanceOf(PlatformRefusal);
    expect(time.slept).toEqual([]);
  });
});

describe("a missing or wrong API key, and other refusals", () => {
  it.each([
    ["no key", { SIM_CARRIER_API_KEY: undefined }, "SIM_CARRIER_API_KEY is not set"],
    ["an empty key", { SIM_CARRIER_API_KEY: "  " }, "SIM_CARRIER_API_KEY is not set"],
    [
      "the placeholder",
      { SIM_CARRIER_API_KEY: `cs_test_${"x".repeat(43)}` },
      "SIM_CARRIER_API_KEY is the placeholder",
    ],
    [
      "the short placeholder",
      { SIM_CARRIER_API_KEY: "cs_test_xxxxxxxx" },
      "SIM_CARRIER_API_KEY is not an API key of this platform",
    ],
    [
      "a key of another kind",
      { SIM_CARRIER_API_KEY: "not-a-key-of-this-platform-000000" },
      "SIM_CARRIER_API_KEY is not an API key of this platform",
    ],
    ["no API address", { SIM_API_URL: undefined }, "SIM_API_URL is not set"],
    [
      "an address with a password",
      { SIM_API_URL: "http://user:pw@localhost:4000" },
      "SIM_API_URL must be an http or https URL",
    ],
    ["no explorer", { CARDANO_EXPLORER_URL: "" }, "CARDANO_EXPLORER_URL is not set"],
    [
      "a holder that is not an ID",
      { SIM_HOLDER_ORGANISATION_ID: "demo-tea-exports" },
      "SIM_HOLDER_ORGANISATION_ID must be an organisation ID",
    ],
  ] as const)("%s: exit code 1, one line, no stack and no key", async (_name, change, message) => {
    const env = { ...ENV, ...change };
    const { code, lines, seen } = await runWith(["--bill", "CS-DOL-000123"], fakePlatform(), env);
    expect(code).toBe(1);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(message);
    expect(lines[0]).not.toContain("\n");
    expect(lines[0]).not.toMatch(/\bat \w+ \(|Error:/);
    for (const value of [API_KEY, ...Object.values(change as Record<string, string | undefined>), "user:pw"])
      if (value !== undefined && value.trim().length > 8) expect(lines[0]).not.toContain(value);
    expect(seen).toEqual([]);
    expect(() => loadCarrierConfig(env)).toThrow(CarrierConfigError);
  });

  it("a key the platform does not know: exit code 1 and the platform's own words, without the key", async () => {
    const refused = fakePlatform({
      issue: () =>
        json(401, {
          type: "urn:clearshade:problem:unauthenticated",
          title: "Sign-in is required",
          status: 401,
          detail: "The API key is not valid.",
        }),
    });
    const { code, lines, text } = await runWith(["--bill", "CS-DOL-000123"], refused);
    expect(code).toBe(1);
    expect(lines).toEqual([
      "CS-DOL-000123: sending to the platform…",
      "CS-DOL-000123: refused by the platform (401): Sign-in is required. The API key is not valid. Check SIM_CARRIER_API_KEY in simulators/.env.",
    ]);
    expect(text).not.toContain(API_KEY);
    expect(text).not.toMatch(/\bat \w+ \(/);
  });

  it("the platform's refusal of a system's key to issue is printed as it is, with exit code 1", async () => {
    // What POST /v1/titles answers to an API key today (apps/api/src/routes/v1/titles.ts).
    const refused = fakePlatform({
      issue: () =>
        json(403, {
          type: "urn:clearshade:problem:forbidden",
          title: "This action is not allowed",
          status: 403,
          detail: "A signed-in carrier user issues a title.",
        }),
    });
    const { code, lines, seen } = await runWith(["--bill", "CS-DOL-000123"], refused);
    expect(code).toBe(1);
    expect(lines.at(-1)).toBe(
      "CS-DOL-000123: refused by the platform (403): This action is not allowed. A signed-in carrier user issues a title. The key's role or scopes do not allow this.",
    );
    // Nothing was asked after the refusal.
    expect(seen).toHaveLength(1);
  });

  it("a platform that is not there, or answers what is not its API, is said in one line without the key", async () => {
    const down: Fetch = () => Promise.reject(new TypeError(`fetch failed for ${API_KEY}`));
    const lines: string[] = [];
    const code = await run(["--bill", "CS-DOL-000123"], ENV, {
      print: (line) => lines.push(line),
      fetch: down,
    });
    expect(code).toBe(1);
    expect(lines.at(-1)).toBe(
      "CS-DOL-000123: the platform did not answer as expected: TypeError. Is the API running at SIM_API_URL?",
    );
    expect(lines.join("\n")).not.toContain(API_KEY);

    const odd = await runWith(
      ["--bill", "CS-DOL-000123"],
      fakePlatform({ issue: () => json(202, { ok: true }) }),
    );
    expect(odd.code).toBe(1);
    expect(odd.lines.at(-1)).toContain("its answer is not a title");

    const platform = createPlatform({ apiUrl: "http://localhost:4000", apiKey: API_KEY, fetch: down });
    const error = await platform.getTransaction(TRANSACTION_ID).catch((thrown: unknown) => thrown);
    expect(String((error as Error).message)).not.toContain(API_KEY);
  });
});
