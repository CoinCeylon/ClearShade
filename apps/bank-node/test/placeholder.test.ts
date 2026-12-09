import { describe, expect, it } from "vitest";

import * as mod from "../src/index.js";

describe("@clearshade/bank-node", () => {
  it("loads", () => {
    expect(mod.packageName).toBe("@clearshade/bank-node");
  });
});
