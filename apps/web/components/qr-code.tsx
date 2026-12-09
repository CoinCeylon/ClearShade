"use client";

import { cn, Skeleton } from "@clearshade/ui";
import QRCode from "qrcode";
import { useEffect, useState } from "react";

/**
 * A QR code of `value`, drawn as an image. The library's SVG is never put into the page as markup:
 * it is encoded into the image's address, so nothing in it can run or restyle the page.
 */
export function QrCode({ value, label, className }: { value: string; label: string; className?: string }) {
  const [drawn, setDrawn] = useState<{ value: string; src: string | null }>();

  useEffect(() => {
    let current = true;
    // Level M recovers from about 15% damage: enough for a printed bill that gets folded and stamped.
    QRCode.toString(value, { type: "svg", errorCorrectionLevel: "M", margin: 4 })
      .then((svg) => {
        if (current) setDrawn({ value, src: `data:image/svg+xml;utf8,${encodeURIComponent(svg)}` });
      })
      .catch(() => {
        if (current) setDrawn({ value, src: null });
      });
    return () => {
      current = false;
    };
  }, [value]);

  if (drawn?.value !== value) {
    return (
      <div role="status" className={cn("aspect-square", className)}>
        <span className="sr-only">Drawing the QR code</span>
        <Skeleton className="size-full" />
      </div>
    );
  }
  if (drawn.src === null) {
    return (
      <p role="alert" className="text-danger">
        The QR code could not be drawn. Reload the page to try again.
      </p>
    );
  }
  return (
    // A plain <img>: a data: address cannot go through the framework's image optimiser, and needs none.
    <img src={drawn.src} alt={label} className={cn("aspect-square bg-white", className)} />
  );
}
