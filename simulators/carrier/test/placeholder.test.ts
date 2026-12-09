import { describe, expect, it } from "vitest";

import * as mod from "../src/index.js";

describe("@clearshade/sim-carrier", () => {
  it("loads", () => {
    expect(mod.packageName).toBe("@clearshade/sim-carrier");
  });
});
