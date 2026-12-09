// @vitest-environment node
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { VIEWS } from "@/components/sea";

const publicFile = (path: string) => fileURLToPath(new URL(`../public${path}`, import.meta.url));
const percent = (fraction: number) => `${Number((fraction * 100).toFixed(2))}%`;

const shots = Object.entries(VIEWS).flatMap(([name, view]) => [
  { name, on: "", shot: view.wide, both: "narrow" in view },
  ...("narrow" in view ? [{ name: `${name} (narrow)`, on: "max-lg:", shot: view.narrow, both: true }] : []),
]);

describe("sea views", () => {
  it.each(shots)("$name: the still picture is cropped like the moving layer", ({ on, shot, both }) => {
    // A view with two crops marks the wide one `lg:` and the narrow one `max-lg:`.
    const prefix = both && on === "" ? "lg:" : on;
    const [x, y] = shot.framing.focus.map(percent);
    expect(shot.frame.split(" ").sort()).toEqual(
      [`object-[${x}_${y}]`, `origin-[${x}_${y}]`, `scale-[${shot.framing.zoom}]`]
        .map((name) => prefix + name)
        .sort(),
    );
    // Room for the view to shift with the pointer without showing the photograph's edge.
    expect(shot.framing.zoom).toBeGreaterThanOrEqual(1.04);
    for (const value of shot.framing.focus) {
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThanOrEqual(1);
    }
  });

  it.each(Object.entries(VIEWS))("%s: its photograph and ship outline are in public/scene", (_name, view) => {
    expect(existsSync(publicFile(view.scene.photo))).toBe(true);
    if (view.scene.ship) expect(existsSync(publicFile(view.scene.ship.mask))).toBe(true);
  });

  it.each(Object.entries(VIEWS))("%s: positions are fractions of the photograph", (_name, { scene }) => {
    const points = [...(scene.lamps ?? []).map((lamp) => lamp.at), ...(scene.ship ? [scene.ship.pivot] : [])];
    for (const value of [scene.horizon, ...points.flat()]) {
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThanOrEqual(1);
    }
    expect(scene.lamps?.length ?? 0).toBeLessThanOrEqual(4);
  });
});
