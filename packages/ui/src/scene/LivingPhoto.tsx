"use client";

import { useEffect, useRef, useState } from "react";

import { cn } from "../cn.js";
import {
  createLivingPhoto,
  type LivingPhotoHandle,
  type PhotoFraming,
  type PhotoScene,
} from "./living-photo.js";

export type LivingPhotoProps = {
  scene: PhotoScene;
  framing: PhotoFraming;
  className?: string;
};

/**
 * The moving layer over a photograph of the sea. It fills its nearest positioned ancestor and
 * fades in over the still picture that the caller draws underneath with the same framing.
 *
 * Decorative: hidden from assistive technology. It does not start at all for people who ask for
 * reduced motion, or where WebGL 2 is missing; the still picture is then the whole scene. It stops
 * drawing while it is off screen or the tab is hidden.
 */
export function LivingPhoto({ scene, framing, className }: LivingPhotoProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;

    let cancelled = false;
    let stop: (() => void) | undefined;

    const start = (handle: LivingPhotoHandle) => {
      let onScreen = true;
      const sync = () => handle.setRunning(onScreen && document.visibilityState === "visible");
      const measure = () => handle.resize(canvas.clientWidth, canvas.clientHeight);

      const resizeObserver = new ResizeObserver(measure);
      resizeObserver.observe(canvas);
      measure();

      const intersectionObserver = new IntersectionObserver(([entry]) => {
        onScreen = entry?.isIntersecting ?? true;
        sync();
      });
      intersectionObserver.observe(canvas);

      const onPointerMove = (event: PointerEvent) => {
        if (event.pointerType === "touch") return;
        handle.setPointer(
          (event.clientX / window.innerWidth) * 2 - 1,
          (event.clientY / window.innerHeight) * 2 - 1,
        );
      };
      const onContextLost = (event: Event) => {
        event.preventDefault();
        handle.setRunning(false);
        setReady(false);
      };

      document.addEventListener("visibilitychange", sync);
      window.addEventListener("pointermove", onPointerMove, { passive: true });
      canvas.addEventListener("webglcontextlost", onContextLost);
      sync();
      setReady(true);

      return () => {
        document.removeEventListener("visibilitychange", sync);
        window.removeEventListener("pointermove", onPointerMove);
        canvas.removeEventListener("webglcontextlost", onContextLost);
        resizeObserver.disconnect();
        intersectionObserver.disconnect();
        handle.dispose();
      };
    };

    createLivingPhoto(canvas, scene, framing).then(
      (handle) => {
        if (cancelled) handle.dispose();
        else stop = start(handle);
      },
      () => {
        // No WebGL 2, or an image did not load: the still picture underneath stays as it is.
      },
    );

    return () => {
      cancelled = true;
      stop?.();
      setReady(false);
    };
  }, [scene, framing]);

  return (
    <canvas
      ref={canvasRef}
      aria-hidden
      className={cn(
        "absolute inset-0 block size-full transition-opacity duration-700 ease-out",
        ready ? "opacity-100" : "opacity-0",
        className,
      )}
    />
  );
}
