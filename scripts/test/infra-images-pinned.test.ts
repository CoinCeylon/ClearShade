import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const composePath = fileURLToPath(new URL("../../infra/docker-compose.yml", import.meta.url));
const images = [...readFileSync(composePath, "utf8").matchAll(/^\s*image:\s*["']?([^"'\s#]+)/gm)].map(
  (m) => m[1] ?? "",
);

describe("infra/docker-compose.yml", () => {
  it("lists images", () => {
    expect(images.length).toBeGreaterThan(0);
  });

  it.each(images)("infra_images_are_pinned: %s", (image) => {
    const at = image.lastIndexOf(":");
    const tag = at > image.lastIndexOf("/") ? image.slice(at + 1) : "";
    expect(tag, "image needs a tag").not.toBe("");
    expect(tag, "never use latest").not.toBe("latest");
    // A bare major version (postgres:16) floats; require at least major.minor.
    expect(tag, "pin at least major.minor").toMatch(/^\d+\.\d+/);
  });
});
