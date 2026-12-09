import { describe, expect, it } from "vitest";

import * as mod from "../src/index.js";

describe("@clearshade/api", () => {
  it("loads", () => {
    expect(mod.packageName).toBe("@clearshade/api");
  });
});
