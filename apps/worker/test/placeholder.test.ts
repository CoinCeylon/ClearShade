import { describe, expect, it } from "vitest";

import * as mod from "../src/index.js";

describe("@clearshade/worker", () => {
  it("loads", () => {
    expect(mod.packageName).toBe("@clearshade/worker");
  });
});
