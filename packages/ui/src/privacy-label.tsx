"use client";

import { Badge, type BadgeTone } from "./primitives.js";
import { Tooltip, TooltipContent, TooltipTrigger } from "./overlays.js";

/**
 * Says where a piece of data lives, so users and judges can see the privacy model on every screen.
 * Meaning is carried by the words and the icon; colour only repeats it.
 */
const LABELS = {
  "public-cardano": {
    text: "Public on Cardano",
    hint: "Anyone can read this on the Cardano Preprod test network.",
    tone: "cardano",
  },
  "private-bank": {
    text: "Private to your bank",
    hint: "Stored only in your bank node. Never sent to the platform.",
    tone: "midnight",
  },
  "off-chain": {
    text: "Off-chain",
    hint: "Held by ClearShade and shared only with the parties to this trade.",
    tone: "offchain",
  },
} as const satisfies Record<string, { text: string; hint: string; tone: BadgeTone }>;

export type PrivacyKind = keyof typeof LABELS;

export function PrivacyLabel({ kind, className }: { kind: PrivacyKind; className?: string }) {
  const { text, hint, tone } = LABELS[kind];
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Badge tone={tone} tabIndex={0} className={className}>
          <PrivacyIcon kind={kind} />
          {text}
        </Badge>
      </TooltipTrigger>
      <TooltipContent>{hint}</TooltipContent>
    </Tooltip>
  );
}

/** Eye: visible to all. Lock: private. Folder: held off-chain. */
function PrivacyIcon({ kind }: { kind: PrivacyKind }) {
  const common = {
    "aria-hidden": true,
    width: 14,
    height: 14,
    viewBox: "0 0 16 16",
    fill: "none",
    stroke: "currentColor",
    strokeWidth: 1.5,
    strokeLinecap: "round",
    strokeLinejoin: "round",
  } as const;
  if (kind === "public-cardano") {
    return (
      <svg {...common}>
        <path d="M1.5 8S4 3.5 8 3.5 14.5 8 14.5 8 12 12.5 8 12.5 1.5 8 1.5 8Z" />
        <circle cx="8" cy="8" r="2" />
      </svg>
    );
  }
  if (kind === "private-bank") {
    return (
      <svg {...common}>
        <rect x="3" y="7" width="10" height="7" rx="1.5" />
        <path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2" />
      </svg>
    );
  }
  return (
    <svg {...common}>
      <path d="M1.5 4.5a1 1 0 0 1 1-1h3l1.5 1.5h6.5a1 1 0 0 1 1 1v6.5a1 1 0 0 1-1 1h-11a1 1 0 0 1-1-1Z" />
    </svg>
  );
}
