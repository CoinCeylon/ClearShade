import { describe, expect, it } from "vitest";

import * as mod from "../src/index.js";

describe("@clearshade/sim-bank-core", () => {
  it("loads", () => {
    expect(mod.packageName).toBe("@clearshade/sim-bank-core");
  });
});
