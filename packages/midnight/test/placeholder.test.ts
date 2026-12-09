import { describe, expect, it } from "vitest";

import * as mod from "../src/index.js";

describe("@clearshade/midnight", () => {
  it("loads", () => {
    expect(mod.packageName).toBe("@clearshade/midnight");
  });
});
