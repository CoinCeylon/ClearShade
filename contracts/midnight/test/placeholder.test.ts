import { describe, expect, it } from "vitest";

import * as mod from "../src/index.js";

describe("@clearshade/financing-registry", () => {
  it("loads", () => {
    expect(mod.packageName).toBe("@clearshade/financing-registry");
  });
});
