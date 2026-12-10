import { PrivacyLabel } from "@clearshade/ui";

import { useConfig } from "../providers";

/** Parts that the sign-in page and the signed-in pages share. */

/** The bank's name beside a block of its colour: what tells three consoles apart at a glance. */
export function BankName({ size = "md" }: { size?: "md" | "lg" }) {
  const { displayName } = useConfig();
  return (
    <span className="flex min-w-0 items-center gap-3">
      <span
        aria-hidden
        className={
          size === "lg"
            ? "size-11 shrink-0 rounded-control bg-accent"
            : "size-8 shrink-0 rounded-[0.625rem] bg-accent"
        }
      />
      <span className={size === "lg" ? "type-title min-w-0 text-3xl" : "type-title min-w-0 truncate text-lg"}>
        {displayName}
      </span>
    </span>
  );
}

/** Says, on every page, that nothing here goes through the platform. */
export function PrivateNote() {
  return (
    <p className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-sm text-muted">
      <PrivacyLabel kind="private-bank" />
      <span>This console talks only to your bank’s own node.</span>
    </p>
  );
}

/** Where the page came from, read from the address bar: the proof that the bank serves it itself. */
export function ServedBy() {
  const { networks } = useConfig();
  return (
    <footer className="border-t border-line px-4 py-5 text-sm text-muted sm:px-8">
      <div className="mx-auto flex w-full max-w-[90rem] flex-wrap gap-x-6 gap-y-1">
        <p>
          Served by your bank node at <span className="type-figures text-ink">{window.location.origin}</span>
        </p>
        <p>
          Test networks only: Cardano {capitalise(networks.cardano)}, Midnight {capitalise(networks.midnight)}
          .
        </p>
      </div>
    </footer>
  );
}

const capitalise = (word: string) => word.charAt(0).toUpperCase() + word.slice(1);
