import { describe, expect, it } from "vitest";

import * as mod from "../src/index.js";

describe("@clearshade/ui", () => {
  it("loads", () => {
    expect(mod.packageName).toBe("@clearshade/ui");
  });
});
