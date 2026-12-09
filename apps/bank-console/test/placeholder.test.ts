import { describe, expect, it } from "vitest";

import * as mod from "../src/index.js";

describe("@clearshade/bank-console", () => {
  it("loads", () => {
    expect(mod.packageName).toBe("@clearshade/bank-console");
  });
});
