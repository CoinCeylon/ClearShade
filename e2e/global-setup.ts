/*
 * Fails before any browser step if the demo stack is not up. A missing service is named here,
 * so a rehearsal does not spend minutes inside a half-started sign-in.
 */
const CHECKS: { name: string; url: string }[] = [
  { name: "platform API", url: "http://127.0.0.1:4000/readyz" },
  { name: "worker", url: "http://127.0.0.1:4100/readyz" },
  { name: "web app", url: "http://localhost:3000/sign-in" },
  { name: "Bank A console", url: "http://bank-a.localhost:4101/" },
  { name: "Bank B console", url: "http://bank-b.localhost:4102/" },
  { name: "Bank C console", url: "http://bank-c.localhost:4103/" },
];

export default async function globalSetup(): Promise<void> {
  const down: string[] = [];
  for (const check of CHECKS) {
    try {
      const response = await fetch(check.url, { signal: AbortSignal.timeout(8_000) });
      if (!response.ok) down.push(`${check.name} answered ${response.status} at ${check.url}`);
    } catch (error) {
      const message = error instanceof Error ? error.message : "no answer";
      down.push(`${check.name} did not answer at ${check.url} (${message})`);
    }
  }
  if (down.length > 0) {
    throw new Error(
      `The demo stack is not ready:\n${down.map((line) => `- ${line}`).join("\n")}\nStart it with the steps in docs/RUN.md, then run pnpm e2e:smoke again.`,
    );
  }
}
