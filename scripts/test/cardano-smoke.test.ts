import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  encodeTitleDatum,
  findTitleUtxo,
  readKeyWitnesses,
  readTransaction,
  toCbor,
} from "@clearshade/cardano";
import { afterAll, describe, expect, it } from "vitest";

import { progressFile, ProgressSchema, progressTable, type Progress } from "../src/lib/smoke-progress.js";
import {
  ALL_FLOWS,
  parseFlows,
  PARTY_KEYS,
  runSmoke,
  smokeContracts,
  SmokeRefusal,
  stepNames,
} from "../src/lib/smoke.js";
import { blueprint, contracts, deployment, memoryStore, world } from "./smoke-chain.js";

/*
 * The smoke run against a chain in memory that holds the compiled validators: every transaction
 * is built by the real builders and evaluated on this machine. Nothing is sent to a network and
 * no key file is read; the parties are test keys made from constants (smoke-chain.ts).
 */

// A flow builds and evaluates several transactions: far under a second each here, but the first
// one in a process also sets Mesh up, so each test that runs a flow has a limit of its own.
const FLOW = { timeout: 60_000 };

const folder = mkdtempSync(join(tmpdir(), "cs-smoke-test-"));
afterAll(() => rmSync(folder, { recursive: true, force: true }));

const refusal = async (running: Promise<unknown>): Promise<string> => {
  const error = await running.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  expect(error).toBeInstanceOf(SmokeRefusal);
  return (error as SmokeRefusal).message;
};

const titleOnChain = (made: ReturnType<typeof world>, titleId: string) =>
  findTitleUtxo({ provider: made.chain, deployment: contracts }, titleId);

describe("what the smoke run refuses before it builds anything", () => {
  it("refuses a network that is not Preprod or the devnet", () => {
    for (const network of ["mainnet", "preview", ""])
      expect(() => smokeContracts({ network, deployment, blueprint })).toThrow(
        /for preprod or devnet only \(test networks\)/,
      );
  });

  it("refuses when the title is not deployed, and says how to deploy it", () => {
    expect(() =>
      smokeContracts({ network: "preprod", deployment: { ...deployment, title: null }, blueprint }),
    ).toThrow(
      /the title validator is not deployed on preprod.*pnpm deploy:cardano --network preprod --only title/s,
    );
    expect(() =>
      smokeContracts({ network: "preprod", deployment: { ...deployment, title: null }, blueprint }),
    ).toThrow(SmokeRefusal);
  });

  it("refuses a deployment file for another network, or one plutus.json no longer gives", () => {
    expect(() => smokeContracts({ network: "devnet", deployment, blueprint })).toThrow(
      /the deployment file is for preprod, not devnet/,
    );
    const stale = { ...deployment, registry: { ...deployment.registry!, scriptHash: "00".repeat(28) } };
    expect(() => smokeContracts({ network: "preprod", deployment: stale, blueprint })).toThrow(SmokeRefusal);
  });

  it("gives the contracts of a deployment that is whole", () => {
    expect(smokeContracts({ network: "preprod", deployment, blueprint })).toEqual(contracts);
  });

  it("refuses a carrier key that is not a carrier of the registry on the chain", async () => {
    const made = world({ registry: { carriers: [{ keyHash: "c0".repeat(28), code: "OTHR" }] } });
    const message = await refusal(runSmoke(made.env, { flows: ["issue"], resume: false }));
    expect(message).toContain(`the carrier key ${made.parties.carrier.keyHash}`);
    expect(message).toContain(`${"c0".repeat(28)} (OTHR)`);
    expect(message).toContain(
      "pnpm registry:update --network preprod --datum <file.json> --admin admin-1 --admin admin-2",
    );
    expect(message).toContain("no registry update was run");
    expect(made.chain.submitted).toEqual([]);
    expect(Object.values(made.parties).flatMap((party) => party.signed)).toEqual([]);
  });

  it("refuses a flow that needs a bank when the bank key is not a bank of the registry", async () => {
    for (const flow of ["sale", "bank-sale"] as const) {
      const made = world({ registry: { banks: ["b0".repeat(28)] } });
      const message = await refusal(runSmoke(made.env, { flows: [flow], resume: false }));
      expect(message).toContain(`the bank key ${made.parties.bank.keyHash}`);
      expect(message).toContain(`"${made.parties.bank.keyHash}" added to banks`);
      expect(message).toContain("pnpm registry:update --network preprod");
      expect(made.chain.submitted).toEqual([]);
    }
  });

  it("names both keys when neither is in the registry", async () => {
    const made = world({ registry: { carriers: [], banks: [] } });
    const message = await refusal(runSmoke(made.env, { flows: [...ALL_FLOWS], resume: false }));
    expect(message).toContain("the carrier key");
    expect(message).toContain("the bank key");
    expect(message).toContain("The flows sale and bank-sale need a registry bank");
  });

  it("refuses a fee sponsor with one large output: it has nothing to pay from beside its collateral", async () => {
    const made = world({ sponsor: [500_000_000n] });
    const message = await refusal(runSmoke(made.env, { flows: ["issue"], resume: false }));
    expect(message).toContain("Not enough test ADA for this run. Nothing was built or sent.");
    expect(message).toContain(
      `fee-sponsor (${made.parties.feeSponsor.address}) holds 0.000000 tADA to pay from`,
    );
    // Issue: 1 tADA for the fee, 3 locked with the title, 2 to spare.
    expect(message).toContain("needs 6.000000 tADA");
    expect(message).toContain("pnpm cardano:send --network preprod --from deployer --to fee-sponsor --ada 6");
    expect(made.chain.submitted).toEqual([]);
  });

  it("refuses a fee sponsor with no output large enough to be collateral", async () => {
    const made = world({ sponsor: [3_000_000n, 4_000_000n] });
    const message = await refusal(runSmoke(made.env, { flows: ["issue"], resume: false }));
    expect(message).toContain("holds 7.000000 tADA and no ADA-only output of at least 5.000000 tADA");
    // One send for the collateral output; what it holds already covers the 6 tADA beside it.
    expect(message.match(/pnpm cardano:send/g)).toHaveLength(1);
    expect(message).toContain("--to fee-sponsor --ada 6");
  });

  it("lists every shortfall in one message: the fee sponsor's and the importer's", async () => {
    const made = world({ sponsor: [6_000_000n, 4_000_000n], importer: [] });
    const message = await refusal(runSmoke(made.env, { flows: ["sale"], resume: false }));
    // sale: five sponsored steps (5 tADA), the title (3), the minted output (2), 2 to spare.
    expect(message).toContain(
      "holds 4.000000 tADA to pay from beside its collateral output of 6.000000 tADA and needs 12.000000 tADA",
    );
    expect(message).toContain("pnpm cardano:send --network preprod --from deployer --to fee-sponsor --ada 8");
    // The importer pays for the Buy: 1 tADA for the fee, 4 in two payment outputs, 2 to spare.
    expect(message).toContain(
      `deployer (${made.parties.importer.address}) holds 0.000000 tADA and no ADA-only output`,
    );
    expect(message).toContain("pnpm cardano:send --network preprod --from fee-sponsor --to deployer --ada 6");
    expect(message).toContain("pnpm cardano:send --network preprod --from fee-sponsor --to deployer --ada 7");
    expect(made.chain.submitted).toEqual([]);
  });

  it("asks nothing of the importer in a flow the importer does not pay for", async () => {
    const made = world({ importer: [] });
    const { runs } = await runSmoke(made.env, { flows: ["issue"], resume: false });
    expect(runs).toHaveLength(1);
  });

  it("knows the flows, and takes issue when none is named", () => {
    expect(parseFlows(undefined)).toEqual(["issue"]);
    expect(parseFlows("bank-sale")).toEqual(["bank-sale"]);
    expect(parseFlows("all")).toEqual(["pledge", "sale", "bank-sale", "enforce", "surrender"]);
    expect(() => parseFlows("mainnet")).toThrow(
      /--flow must be one of issue, pledge, sale, bank-sale, enforce, surrender or all/,
    );
    expect(stepNames("sale")).toEqual(["Issue", "Pledge", "List", "tUSD-D mint", "Buy", "tUSD-D burn"]);
  });

  it("generates no key: every party is a role's key file, three of them the deployer's mnemonic", () => {
    expect(PARTY_KEYS).toEqual({
      carrier: { role: "carrier", account: 0 },
      feeSponsor: { role: "fee-sponsor", account: 0 },
      bank: { role: "bank-c-member", account: 0 },
      importer: { role: "deployer", account: 0 },
      exporter: { role: "deployer", account: 1 },
      lender: { role: "deployer", account: 2 },
    });
  });
});

describe("the issue flow", () => {
  it("mints one test title, checks it on the chain, records it and prints the table", FLOW, async () => {
    const path = join(folder, "issue", "preprod.json");
    const made = world({ progress: progressFile(path) });
    const { runs, table } = await runSmoke(made.env, { flows: ["issue"], resume: false });

    // One transaction, signed by the carrier and the fee sponsor and by nobody else.
    expect(made.chain.submitted).toHaveLength(1);
    const sent = made.chain.submitted[0]!;
    const { txHash } = readTransaction(sent);
    expect(readKeyWitnesses(sent)).toHaveLength(2);
    expect(made.parties.carrier.signed).toHaveLength(1);
    expect(made.parties.feeSponsor.signed).toHaveLength(1);
    for (const idle of ["bank", "exporter", "lender", "importer"] as const)
      expect(made.parties[idle].signed).toEqual([]);

    // The title is at the title script's enterprise address with an inline datum, held by the exporter.
    const titleId = runs[0]!.titleId!;
    const title = await titleOnChain(made, titleId);
    expect(title.utxo.output.address).toBe(contracts.title.address);
    expect(title.utxo.output.plutusData).toBeDefined();
    expect(title.ref.txHash).toBe(txHash);
    expect(title.datum).toEqual({
      version: 1n,
      carrier: made.parties.carrier.keyHash,
      blCommitment: "b1".repeat(32),
      docCommitment: "d0".repeat(32),
      holder: made.parties.exporter.keyHash,
      status: { kind: "Active" },
    });

    // The progress file: the flow, the step, the hash, the title and times.
    const recorded = JSON.parse(readFileSync(path, "utf8")) as Progress;
    expect(recorded).toEqual({
      network: "preprod",
      runs: [
        {
          flow: "issue",
          titleId,
          startedAt: "2026-12-10T12:00:00.000Z",
          finishedAt: "2026-12-10T12:00:00.000Z",
          steps: [
            {
              step: "Issue",
              txHash,
              validUntil: "2026-12-10T12:30:00.000Z",
              submittedAt: "2026-12-10T12:00:00.000Z",
              confirmedAt: "2026-12-10T12:00:00.000Z",
            },
          ],
        },
      ],
    });

    expect(table).toBe(
      [
        "| Flow | Step | Transaction | Explorer |",
        "| --- | --- | --- | --- |",
        `| issue | Issue | \`${txHash}\` | https://preprod.cardanoscan.io/transaction/${txHash} |`,
      ].join("\n"),
    );
    expect(made.lines.join("\n")).toContain(
      `Issue: sent, https://preprod.cardanoscan.io/transaction/${txHash}`,
    );
  });

  it("names no explorer for the devnet", () => {
    const run = {
      flow: "issue" as const,
      titleId: null,
      startedAt: "2026-12-10T12:00:00.000Z",
      finishedAt: null,
      steps: [],
    };
    expect(progressTable("devnet", [run])).not.toContain("http");
  });

  it("stops when the chain shows another datum than the builder said", FLOW, async () => {
    const made = world();
    // A chain reader that shows the title with another holder than the transaction wrote.
    const land = made.chain.land.bind(made.chain);
    made.chain.land = (txHash) => {
      land(txHash);
      const title = made.chain.utxos.find((utxo) => utxo.output.address === contracts.title.address);
      if (title)
        title.output.plutusData = toCbor(
          encodeTitleDatum({
            version: 1n,
            carrier: made.parties.carrier.keyHash,
            blCommitment: "b1".repeat(32),
            docCommitment: "d0".repeat(32),
            holder: made.parties.importer.keyHash,
            status: { kind: "Active" },
          }),
        );
    };
    await expect(runSmoke(made.env, { flows: ["issue"], resume: false })).rejects.toThrow(
      /the title's datum on the chain is not the one the builder said/,
    );
    const unfinished = made.env.progress.read()?.runs[0];
    expect(unfinished?.finishedAt).toBeNull();
    expect(unfinished?.steps[0]?.confirmedAt).toBeNull();
  });
});

describe("the pledge flow", () => {
  it("walks Issue, Pledge, ReleasePledge, Transfer, each step built on the one before", FLOW, async () => {
    const made = world();
    const { runs, table } = await runSmoke(made.env, { flows: ["pledge"], resume: false });
    const run = runs[0]!;
    expect(run.steps.map((step) => step.step)).toEqual(["Issue", "Pledge", "ReleasePledge", "Transfer"]);
    expect(made.chain.submitted.map((tx) => readTransaction(tx).txHash)).toEqual(
      run.steps.map((step) => step.txHash),
    );
    expect(run.finishedAt).not.toBeNull();

    // Who signed what: the builder names the parties, the fee sponsor signs every step.
    const { parties } = made;
    expect(parties.feeSponsor.signed).toHaveLength(4);
    expect(parties.carrier.signed).toHaveLength(1);
    // The exporter holds: Pledge and Transfer. The lender: Pledge and ReleasePledge.
    expect(parties.exporter.signed).toHaveLength(2);
    expect(parties.lender.signed).toHaveLength(2);
    expect(parties.importer.signed).toEqual([]);
    expect(made.chain.submitted.map((tx) => readKeyWitnesses(tx).length)).toEqual([2, 3, 2, 2]);

    const title = await titleOnChain(made, run.titleId!);
    expect(title.datum.holder).toBe(parties.importer.keyHash);
    expect(title.datum.status).toEqual({ kind: "Active" });
    expect(title.ref.txHash).toBe(run.steps[3]!.txHash);
    expect(table.split("\n")).toHaveLength(6);
    // The Pledge's range is the ten minutes the builder fixes.
    expect(run.steps[1]!.validUntil).toBe("2026-12-10T12:10:00.000Z");
  });
});

describe("--resume", () => {
  /** A pledge flow that stops at its Pledge: sent, and never seen in a block by that run. */
  async function stoppedAtPledge() {
    const made = world();
    made.env.confirmTimeoutMs = 40;
    const { runs } = await runSmoke(made.env, { flows: ["issue"], resume: false });
    expect(runs[0]!.finishedAt).not.toBeNull();
    // Blocks stop coming after the Issue of the next flow.
    const confirmed = made.chain.onTxConfirmed.bind(made.chain);
    let blocks = 1;
    made.chain.onTxConfirmed = (txHash, callback) => {
      if (blocks === 0) made.chain.confirms = false;
      blocks -= 1;
      confirmed(txHash, callback);
    };
    await expect(runSmoke(made.env, { flows: ["pledge"], resume: false })).rejects.toThrow(
      /was not confirmed within/,
    );
    made.chain.onTxConfirmed = confirmed;
    made.chain.confirms = true;
    const run = made.env.progress.read()!.runs[1]!;
    expect(run.steps.map((step) => [step.step, step.confirmedAt !== null])).toEqual([
      ["Issue", true],
      ["Pledge", false],
    ]);
    return { made, pledgeTx: run.steps[1]!.txHash, titleId: run.titleId! };
  }

  it("does not send a submitted step twice: it finds it in a block and goes on", FLOW, async () => {
    const { made, pledgeTx, titleId } = await stoppedAtPledge();
    expect(made.chain.submitted).toHaveLength(3);
    // The Pledge gets into a block after the run stopped.
    made.chain.land(pledgeTx);

    const { runs } = await runSmoke(made.env, { flows: ["pledge"], resume: true });
    // Issue (first flow), Issue, Pledge, and now only ReleasePledge and Transfer.
    expect(made.chain.submitted).toHaveLength(5);
    expect(made.chain.submitted.filter((tx) => readTransaction(tx).txHash === pledgeTx)).toHaveLength(1);
    expect(runs[0]!.titleId).toBe(titleId);
    expect(runs[0]!.steps.map((step) => step.step)).toEqual(["Issue", "Pledge", "ReleasePledge", "Transfer"]);
    expect(runs[0]!.steps[1]!.txHash).toBe(pledgeTx);
    expect(runs[0]!.finishedAt).not.toBeNull();
    expect(made.lines.join("\n")).toContain("Pledge: sent earlier and found in a block");
    // The exporter signed one Pledge and one Transfer; no second Pledge was ever built.
    expect(made.parties.exporter.signed).toHaveLength(2);
    // The finished issue flow was left alone, and no new run was started.
    expect(made.env.progress.read()!.runs).toHaveLength(2);
  });

  it(
    "waits for a submitted step that can still get into a block, and does not build it again",
    FLOW,
    async () => {
      const { made, pledgeTx } = await stoppedAtPledge();
      // Still pending: the resumed run waits, and this time the block comes.
      const { runs } = await runSmoke(made.env, { flows: ["pledge"], resume: true });
      expect(made.chain.submitted).toHaveLength(5);
      expect(runs[0]!.steps[1]!.txHash).toBe(pledgeTx);
      expect(made.lines.join("\n")).toContain("is not in a block yet and can still get into one");
    },
  );

  it("builds a step again only when its transaction can no longer get into a block", FLOW, async () => {
    const { made, pledgeTx } = await stoppedAtPledge();
    // The node dropped it, and its ten minutes of validity (and the grace after them) are over.
    made.chain.drop(pledgeTx);
    made.chain.tip += 13 * 60;

    const { runs } = await runSmoke(made.env, { flows: ["pledge"], resume: true });
    expect(made.chain.submitted).toHaveLength(6);
    expect(runs[0]!.steps.map((step) => step.step)).toEqual(["Issue", "Pledge", "ReleasePledge", "Transfer"]);
    expect(runs[0]!.steps[1]!.txHash).not.toBe(pledgeTx);
    expect(made.lines.join("\n")).toContain(
      `${pledgeTx} never got into a block and no longer can; building it again`,
    );
  });

  it("does not take a reader that is down for a transaction that is not there", FLOW, async () => {
    const { made, pledgeTx } = await stoppedAtPledge();
    made.chain.drop(pledgeTx);
    made.chain.tip += 13 * 60;
    made.chain.fetchTxInfo = () => Promise.reject(Object.assign(new Error("bad gateway"), { status: 502 }));
    await expect(runSmoke(made.env, { flows: ["pledge"], resume: true })).rejects.toThrow(/bad gateway/);
    expect(made.chain.submitted).toHaveLength(3);
  });

  it("starts the flow from Issue when there is nothing unfinished to resume", FLOW, async () => {
    const made = world();
    const { runs } = await runSmoke(made.env, { flows: ["issue"], resume: true });
    expect(runs[0]!.steps).toHaveLength(1);
    expect(made.lines.join("\n")).toContain("issue: nothing unfinished to resume; starting it from Issue");
  });

  it("refuses a progress file of another network", async () => {
    const store = memoryStore();
    store.write({ network: "devnet", runs: [] });
    const made = world({ progress: store });
    expect(await refusal(runSmoke(made.env, { flows: ["issue"], resume: true }))).toContain(
      "the progress file is for devnet, not preprod",
    );
  });
});

describe("the progress file", () => {
  const FORBIDDEN = /mnemonic|words|key|secret|salt|pepper|bill|seed|password|private/i;

  it("holds flows, steps, hashes, title IDs and times, and no member of any other kind", FLOW, async () => {
    const path = join(folder, "members", "preprod.json");
    const made = world({ progress: progressFile(path) });
    await runSmoke(made.env, { flows: ["pledge"], resume: false });

    const text = readFileSync(path, "utf8");
    const members = new Set<string>();
    JSON.parse(text, (member: string, value: unknown) => {
      if (member !== "" && !/^\d+$/.test(member)) members.add(member);
      return value;
    });
    expect([...members].sort()).toEqual(
      [
        "confirmedAt",
        "finishedAt",
        "flow",
        "network",
        "runs",
        "startedAt",
        "step",
        "steps",
        "submittedAt",
        "titleId",
        "txHash",
        "validUntil",
      ].sort(),
    );
    for (const member of members) expect(member).not.toMatch(FORBIDDEN);
    // No party's key hash or address is in it either: only what the transactions are called.
    for (const party of Object.values(made.parties)) {
      expect(text).not.toContain(party.keyHash);
      expect(text).not.toContain(party.address);
    }
  });

  it("cannot be written with a member the schema does not name", () => {
    const path = join(folder, "strict", "preprod.json");
    const store = progressFile(path);
    const run = {
      flow: "issue" as const,
      titleId: null,
      startedAt: "2026-12-10T12:00:00.000Z",
      finishedAt: null,
      steps: [],
    };
    for (const extra of [{ mnemonic: "a b c" }, { signingKey: "00" }, { salt: "00" }, { billNumber: "X" }]) {
      expect(() => store.write({ network: "preprod", runs: [{ ...run, ...extra }] })).toThrow();
      expect(() => store.write({ network: "preprod", runs: [run], ...extra })).toThrow();
    }
    expect(store.read()).toBeNull();
    expect(ProgressSchema.safeParse({ network: "mainnet", runs: [] }).success).toBe(false);
  });

  it("refuses to read a file in another shape", () => {
    const path = join(folder, "members", "preprod.json");
    const other = join(folder, "strict", "other.json");
    progressFile(other).write(JSON.parse(readFileSync(path, "utf8")) as Progress);
    expect(progressFile(other).read()?.runs).toHaveLength(1);
    writeFileSync(other, JSON.stringify({ network: "preprod", runs: [], mnemonic: "a b c" }));
    expect(() => progressFile(other).read()).toThrow(/is not a smoke-run progress file/);
    expect(progressFile(join(folder, "strict", "absent.json")).read()).toBeNull();
  });
});
