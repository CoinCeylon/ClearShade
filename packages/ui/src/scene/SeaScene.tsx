"use client";

import { useEffect, useRef, useState } from "react";

import { cn } from "../cn.js";
import { ShipOnSwell } from "../states.js";
import { createSeaScene, type SeaMode } from "./sea.js";

export type SeaSceneProps = {
  /** `passage`: backdrop with the ship. `porthole`: close view for loading. `open-sea`: no ship. */
  mode: SeaMode;
  /** Shifts the ship sideways on wide screens, from -0.5 (left) to 0.5 (right). */
  focusX?: number;
  className?: string;
};

/**
 * The 3D sea. Decorative: it is hidden from assistive technology, so the page around it must say
 * everything that matters in text.
 *
 * It draws one still frame for people who ask for reduced motion, stops drawing while it is off
 * screen or the tab is hidden, and falls back to a flat picture when WebGL is not available.
 */
export function SeaScene({ mode, focusX = 0, className }: SeaSceneProps) {
  const frameRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [state, setState] = useState<"starting" | "ready" | "unavailable">("starting");

  useEffect(() => {
    const frame = frameRef.current;
    const canvas = canvasRef.current;
    if (!frame || !canvas) return;

    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
    let handle: ReturnType<typeof createSeaScene>;
    try {
      handle = createSeaScene(canvas, { mode, still: reducedMotion.matches, focusX });
    } catch {
      setState("unavailable");
      return;
    }

    let onScreen = true;
    const sync = () => handle.setRunning(onScreen && document.visibilityState === "visible");

    const resizeObserver = new ResizeObserver(() => handle.resize(frame.clientWidth, frame.clientHeight));
    resizeObserver.observe(frame);
    handle.resize(frame.clientWidth, frame.clientHeight);

    const intersectionObserver = new IntersectionObserver(([entry]) => {
      onScreen = entry?.isIntersecting ?? true;
      sync();
    });
    intersectionObserver.observe(frame);

    const onPointerMove = (event: PointerEvent) => {
      if (event.pointerType === "touch") return;
      handle.setPointer(
        (event.clientX / window.innerWidth) * 2 - 1,
        (event.clientY / window.innerHeight) * 2 - 1,
      );
    };
    const onContextLost = (event: Event) => {
      event.preventDefault();
      setState("unavailable");
    };

    document.addEventListener("visibilitychange", sync);
    window.addEventListener("pointermove", onPointerMove, { passive: true });
    canvas.addEventListener("webglcontextlost", onContextLost);
    sync();
    setState("ready");

    return () => {
      document.removeEventListener("visibilitychange", sync);
      window.removeEventListener("pointermove", onPointerMove);
      canvas.removeEventListener("webglcontextlost", onContextLost);
      resizeObserver.disconnect();
      intersectionObserver.disconnect();
      handle.dispose();
    };
  }, [mode, focusX]);

  return (
    <div ref={frameRef} aria-hidden className={cn("sea-still relative overflow-hidden", className)}>
      {state === "unavailable" ? (
        mode === "open-sea" ? null : (
          <div className="absolute inset-0 grid place-items-center">
            <ShipOnSwell className={mode === "passage" ? "h-48 w-80" : undefined} />
          </div>
        )
      ) : (
        <canvas
          ref={canvasRef}
          className={cn(
            "absolute inset-0 block size-full transition-opacity duration-1000 ease-out",
            state === "ready" ? "opacity-100" : "opacity-0",
          )}
        />
      )}
    </div>
  );
}
