import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const srcDir = fileURLToPath(new URL("../src", import.meta.url));

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? files(p) : [p];
  });
}

describe("browser safety", () => {
  it("no_node_builtins_in_shared", () => {
    const offenders = files(srcDir).filter((p) =>
      /from\s+["']node:|require\(\s*["']node:|\bBuffer\b/.test(readFileSync(p, "utf8")),
    );
    expect(offenders).toEqual([]);
  });
});
