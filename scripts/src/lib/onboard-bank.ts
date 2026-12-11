import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

/*
 * Onboarding one bank (#40): what a bank's node needs in .keys/ before it starts, and what the
 * consortium records about the bank. Run as often as you like: a step whose result is already
 * there is left alone, and a secret is never overwritten. When a file holds something other
 * than what this run would write, the run stops there and names the file, which it leaves alone.
 *
 *   .keys/<bank>/member-secret.hex        the bank's Midnight member secret (made here if missing)
 *   .keys/consortium/audit-tags.json      the bank's audit tag, for the consortium
 *   .keys/consortium/members.json         the bank's leaf and its index in the member tree
 *   .keys/consortium/pepper.hex           the consortium's shared pepper (made here if missing)
 *   .keys/<bank>/pepper.hex               the bank's copy of it
 *   .keys/consortium/peers/<x>--<y>.hex   the secret two banks' nodes share (made here if missing)
 *   .keys/<bank>/peer-secrets.json        the bank's copy of its pairs, as its node reads them
 *   .keys/<bank>/platform-api-key         the bank's platform API key
 *
 * Nothing here prints or logs a secret, and no error quotes a file's content. What needs a
 * network (the member tree on Midnight, the registry on Cardano, the platform's admin API) goes
 * through a port; a port that is left out makes its step "to do", with how to do it.
 * This file imports no SDK, so it is tested offline.
 */

export const BANKS = ["bank-a", "bank-b", "bank-c"] as const;
export type Bank = (typeof BANKS)[number];

export function parseBank(value: string | undefined): Bank {
  const bank = value?.length === 1 ? `bank-${value}` : value;
  if (bank === undefined) throw new Error(`--bank is required: one of ${BANKS.join(", ")}`);
  if (!(BANKS as readonly string[]).includes(bank))
    throw new Error(`--bank must be one of ${BANKS.join(", ")}, not "${value}"`);
  return bank as Bank;
}

/** How the nodes reach each other: on this machine, or inside Compose by service name. */
export type PeerStyle = "local" | "compose";

const PORTS: Record<Bank, number> = { "bank-a": 4101, "bank-b": 4102, "bank-c": 4103 };
const NAMES: Record<Bank, string> = { "bank-a": "Bank A", "bank-b": "Bank B", "bank-c": "Bank C" };

export const peerUrl = (bank: Bank, style: PeerStyle): string =>
  style === "compose" ? `http://${bank}:${PORTS[bank]}` : `http://127.0.0.1:${PORTS[bank]}`;

/** The file of the secret two banks share: the two IDs in order, so both find the same one. */
export const pairFile = (one: Bank, other: Bank): string =>
  `.keys/consortium/peers/${[one, other].sort().join("--")}.hex`;

export type Outcome = "done" | "already" | "todo";
export type StepResult = { step: string; outcome: Outcome; note: string };

export type OnboardPorts = {
  /** The repository root, or a temporary folder in a test. */
  root: string;
  /** Whether git ignores a path relative to the root. Nothing secret is written where it does not. */
  isIgnored: (relativePath: string) => boolean;
  /** Where new secrets come from. */
  randomBytes: (length: number) => Uint8Array;
  /** The audit tag and the member leaf of a member secret, as the registry contract computes them. */
  derive: (memberSecret: Uint8Array) => { auditTag: Uint8Array; leaf: Uint8Array };
  peers: PeerStyle;
  /** Bank C's Cardano member key hash (public), so the other banks' nodes can recognise it. */
  bankCKeyHash?: string | undefined;
  /** The member tree on Midnight, with the admin secret behind `addMember`. */
  registry?: {
    memberIndex(leaf: Uint8Array): Promise<number | null>;
    addMember(leaf: Uint8Array): Promise<number>;
  };
  /** Bank C only: whether its member key hash is among the banks of the registry on Cardano. */
  cardano?: { isMemberBank(keyHash: string): Promise<boolean> };
  /** The platform's admin API: issues the bank's API key. */
  platform?: { issueApiKey(bank: Bank): Promise<string> };
};

const HEX_32 = /^[0-9a-f]{64}$/;
const toHex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");

/** Refuses to continue: a file holds something this run would not have written. */
export class OnboardConflict extends Error {
  constructor(relativePath: string, what: string) {
    super(
      `${relativePath} ${what}. It was left as it is: nothing is ever overwritten here. ` +
        `Look at it yourself, then run this again.`,
    );
    this.name = "OnboardConflict";
  }
}

function assertIgnored(ports: OnboardPorts, relativePath: string): void {
  if (!ports.isIgnored(relativePath))
    throw new Error(
      `${relativePath} is not git-ignored, so nothing is written there. Add ".keys/" to .gitignore first.`,
    );
}

/** Writes a new file with mode 0600. Fails instead of overwriting (the `wx` flag). */
function writeNew(ports: OnboardPorts, relativePath: string, content: string): void {
  assertIgnored(ports, relativePath);
  const path = resolve(ports.root, relativePath);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, content, { flag: "wx", mode: 0o600 });
}

/** Replaces a file of public records (never a secret) in one step, with mode 0600. */
function writeRecord(ports: OnboardPorts, relativePath: string, value: unknown): void {
  assertIgnored(ports, relativePath);
  const path = resolve(ports.root, relativePath);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  renameSync(temporary, path);
}

const exists = (ports: OnboardPorts, relativePath: string): boolean =>
  existsSync(resolve(ports.root, relativePath));

const read = (ports: OnboardPorts, relativePath: string): string =>
  readFileSync(resolve(ports.root, relativePath), "utf8");

/** A 32-byte secret in hexadecimal. The error names the file, never its content. */
function readHexSecret(ports: OnboardPorts, relativePath: string): string {
  const hex = read(ports, relativePath).trim();
  if (!HEX_32.test(hex)) throw new OnboardConflict(relativePath, "is not a 32-byte hex secret");
  return hex;
}

/** The secret in a file, made first when the file is not there. */
function secretOf(ports: OnboardPorts, relativePath: string): { hex: string; made: boolean } {
  if (exists(ports, relativePath)) return { hex: readHexSecret(ports, relativePath), made: false };
  const hex = toHex(ports.randomBytes(32));
  if (!HEX_32.test(hex)) throw new Error("the source of random bytes did not give 32 bytes");
  writeNew(ports, relativePath, `${hex}\n`);
  return { hex, made: true };
}

function readRecord<T>(ports: OnboardPorts, relativePath: string): Record<string, T> {
  if (!exists(ports, relativePath)) return {};
  let value: unknown;
  try {
    value = JSON.parse(read(ports, relativePath));
  } catch {
    throw new OnboardConflict(relativePath, "is not JSON");
  }
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new OnboardConflict(relativePath, "is not a JSON object");
  return value as Record<string, T>;
}

type PeerEntry = { id: string; name: string; keyHash?: string; url: string; secret: string };

/** One bank, start to finish. Returns one line per step; throws before changing a file it would contradict. */
export async function onboardBank(bank: Bank, ports: OnboardPorts): Promise<StepResult[]> {
  const steps: StepResult[] = [];
  const say = (step: string, outcome: Outcome, note: string) => steps.push({ step, outcome, note });

  // 1. The member secret: the bank's membership proof and the source of its audit tag.
  const memberFile = `.keys/${bank}/member-secret.hex`;
  const member = secretOf(ports, memberFile);
  say("member secret", member.made ? "done" : "already", memberFile);
  const { auditTag, leaf } = ports.derive(Uint8Array.from(Buffer.from(member.hex, "hex")));

  // 2. The audit tag, for the consortium: it can recognise the bank's claims in an audit.
  const tagsFile = ".keys/consortium/audit-tags.json";
  const tags = readRecord<string>(ports, tagsFile);
  const tag = toHex(auditTag);
  if (tags[bank] === tag) say("audit tag", "already", tagsFile);
  else if (tags[bank] !== undefined)
    throw new OnboardConflict(tagsFile, `holds another audit tag for ${bank} than its member secret gives`);
  else {
    writeRecord(ports, tagsFile, { ...tags, [bank]: tag });
    say("audit tag", "done", tagsFile);
  }

  // 3. The member tree on Midnight.
  const membersFile = ".keys/consortium/members.json";
  const members = readRecord<{ leaf: string; index: number }>(ports, membersFile);
  const recorded = members[bank];
  if (recorded !== undefined && recorded.leaf !== toHex(leaf))
    throw new OnboardConflict(
      membersFile,
      `holds another member leaf for ${bank} than its member secret gives`,
    );
  if (recorded !== undefined)
    say("member of the registry", "already", `${membersFile}: index ${recorded.index}`);
  else if (ports.registry === undefined)
    say(
      "member of the registry",
      "todo",
      "needs the consortium's wallet on the network: pnpm deploy:midnight adds the leaf unless it is in the tree",
    );
  else {
    const index = (await ports.registry.memberIndex(leaf)) ?? (await ports.registry.addMember(leaf));
    writeRecord(ports, membersFile, { ...members, [bank]: { leaf: toHex(leaf), index } });
    say("member of the registry", "done", `${membersFile}: index ${index}`);
  }

  // 4. The consortium's shared pepper, and the bank's copy of it.
  const pepperSource = ".keys/consortium/pepper.hex";
  const pepper = secretOf(ports, pepperSource);
  if (pepper.made) say("consortium pepper", "done", pepperSource);
  const pepperFile = `.keys/${bank}/pepper.hex`;
  if (!exists(ports, pepperFile)) {
    writeNew(ports, pepperFile, `${pepper.hex}\n`);
    say("pepper", "done", pepperFile);
  } else if (readHexSecret(ports, pepperFile) === pepper.hex) say("pepper", "already", pepperFile);
  else throw new OnboardConflict(pepperFile, "is not the consortium's pepper");

  // 5. The secret this bank's node shares with each other bank's node.
  const others = BANKS.filter((other) => other !== bank);
  const peers: PeerEntry[] = others.map((other) => {
    const pair = secretOf(ports, pairFile(bank, other));
    if (pair.made) say(`peer secret with ${other}`, "done", pairFile(bank, other));
    return {
      id: other,
      name: NAMES[other],
      ...(other === "bank-c" && ports.bankCKeyHash ? { keyHash: ports.bankCKeyHash } : {}),
      url: peerUrl(other, ports.peers),
      secret: pair.hex,
    };
  });
  const peersFile = `.keys/${bank}/peer-secrets.json`;
  const wanted = `${JSON.stringify({ peers }, null, 2)}\n`;
  if (!exists(ports, peersFile)) {
    writeNew(ports, peersFile, wanted);
    say("peer secrets", "done", peersFile);
  } else if (read(ports, peersFile) === wanted) say("peer secrets", "already", peersFile);
  else
    throw new OnboardConflict(
      peersFile,
      "is not what the consortium's pair secrets and these addresses give",
    );
  if (bank !== "bank-c" && !ports.bankCKeyHash)
    say(
      "Bank C's key hash",
      "todo",
      "not known here (pnpm keys:generate writes it): without it this node takes no bank-confirmed sale to Bank C",
    );

  // 6. The platform API key.
  const apiKeyFile = `.keys/${bank}/platform-api-key`;
  if (exists(ports, apiKeyFile)) say("platform API key", "already", apiKeyFile);
  else if (ports.platform === undefined)
    say(
      "platform API key",
      "todo",
      `the platform admin issues it (POST /v1/api-keys); put it in ${apiKeyFile} with mode 0600`,
    );
  else {
    writeNew(ports, apiKeyFile, `${await ports.platform.issueApiKey(bank)}\n`);
    say("platform API key", "done", apiKeyFile);
  }

  // 7. Bank C on Cardano: its member key hash among the registry's banks.
  if (bank === "bank-c") {
    const keyHash = ports.bankCKeyHash;
    if (ports.cardano !== undefined && keyHash && (await ports.cardano.isMemberBank(keyHash)))
      say("member bank on Cardano", "already", "its key hash is in the registry datum");
    else
      say(
        "member bank on Cardano",
        "todo",
        "pnpm registry:update adds its key hash to the registry's banks, signed by two of the three admins",
      );
  }

  return steps;
}

/** One line per step, for a person. No line holds a secret: a note is a path or an instruction. */
export const formatSteps = (bank: Bank, steps: readonly StepResult[]): string[] => [
  `Onboarding ${bank}:`,
  ...steps.map(({ step, outcome, note }) => `  ${outcome.padEnd(7)} ${step}: ${note}`),
  steps.some((step) => step.outcome === "todo")
    ? "Steps marked todo need a person or a network; run this again afterwards."
    : "Nothing is left to do.",
];
