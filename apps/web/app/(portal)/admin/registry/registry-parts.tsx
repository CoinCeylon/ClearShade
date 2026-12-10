"use client";

import { Badge, Notice, type BadgeTone } from "@clearshade/ui";
import type { ReactNode } from "react";

import { Hex } from "@/components/facts";
import type { RegistryDiff, RegistryWarning } from "@/lib/admin/registry-draft";
import type { MemberKind, MemberName } from "@/lib/api/admin";
import type { TxStatus } from "@/lib/api/transactions";

import { nameOf } from "../admin-parts";

/* Pieces the registry update screens share (issue #57). */

export const REGISTRY_UPDATES_KEY = ["admin", "registry-updates"] as const;
export const registryUpdateKey = (id: string) => [...REGISTRY_UPDATES_KEY, id] as const;

const STATUS: Record<TxStatus, { label: string; tone: BadgeTone }> = {
  built: { label: "Waiting for signatures", tone: "neutral" },
  signed: { label: "Signed", tone: "neutral" },
  submitted: { label: "Sent to Cardano", tone: "neutral" },
  confirmed: { label: "Confirmed", tone: "ok" },
  expired: { label: "Expired", tone: "neutral" },
  failed: { label: "Failed", tone: "refused" },
};

export function UpdateStatusBadge({ status }: { status: TxStatus }) {
  const { label, tone } = STATUS[status];
  return <Badge tone={tone}>{label}</Badge>;
}

/** A key with the platform's name for it, if it has one. The name is off-chain; the key is what counts. */
export function NamedKey({
  names,
  kind,
  value,
}: {
  names: MemberName[] | undefined;
  kind: MemberKind;
  value: string;
}) {
  const name = nameOf(names, kind, value);
  return (
    <span className="grid gap-0.5">
      {name ? <span className="font-medium">{name}</span> : null}
      <Hex>{value}</Hex>
    </span>
  );
}

function Change({ kind, children }: { kind: "add" | "remove" | "change"; children: ReactNode }) {
  const label = kind === "add" ? "Added" : kind === "remove" ? "Removed" : "Changed";
  return (
    <li className="grid gap-1.5 border-t border-line py-3 first:border-t-0 sm:grid-cols-[6.5rem_minmax(0,1fr)]">
      <span>
        <Badge tone={kind === "add" ? "ok" : kind === "remove" ? "refused" : "neutral"}>{label}</Badge>
      </span>
      <span className="grid gap-1">{children}</span>
    </li>
  );
}

/**
 * What a change does to the registry, line by line. `names` are the platform's names for keys that
 * are in the registry now: a key that is being added has none.
 */
export function DiffView({
  diff,
  names,
  label = "Changes to the registry",
}: {
  diff: RegistryDiff;
  names: MemberName[] | undefined;
  label?: string;
}) {
  if (diff.empty)
    return <p className="text-muted">Nothing changes: this registry is the one on Cardano now.</p>;
  const { carriers, banks, admins, threshold } = diff;
  return (
    <ul aria-label={label} className="grid">
      {carriers.added.map((carrier) => (
        <Change key={`carrier+${carrier.key}`} kind="add">
          <span>
            Carrier <strong className="font-semibold">{carrier.code}</strong>
          </span>
          <Hex>{carrier.key}</Hex>
        </Change>
      ))}
      {carriers.removed.map((carrier) => (
        <Change key={`carrier-${carrier.key}`} kind="remove">
          <span>
            Carrier <strong className="font-semibold">{carrier.code}</strong>
          </span>
          <NamedKey names={names} kind="carrier" value={carrier.key} />
        </Change>
      ))}
      {carriers.recoded.map((carrier) => (
        <Change key={`carrier~${carrier.key}`} kind="change">
          <span>
            Carrier code <strong className="font-semibold">{carrier.from}</strong> becomes{" "}
            <strong className="font-semibold">{carrier.to}</strong>
          </span>
          <NamedKey names={names} kind="carrier" value={carrier.key} />
        </Change>
      ))}
      {banks.added.map((key) => (
        <Change key={`bank+${key}`} kind="add">
          <span>Bank</span>
          <Hex>{key}</Hex>
        </Change>
      ))}
      {banks.removed.map((key) => (
        <Change key={`bank-${key}`} kind="remove">
          <span>Bank</span>
          <NamedKey names={names} kind="bank" value={key} />
        </Change>
      ))}
      {admins.added.map((key) => (
        <Change key={`admin+${key}`} kind="add">
          <span>Admin</span>
          <Hex>{key}</Hex>
        </Change>
      ))}
      {admins.removed.map((key) => (
        <Change key={`admin-${key}`} kind="remove">
          <span>Admin</span>
          <NamedKey names={names} kind="admin" value={key} />
        </Change>
      ))}
      {threshold ? (
        <Change kind="change">
          <span>
            Threshold <strong className="font-semibold">{threshold.from}</strong> becomes{" "}
            <strong className="font-semibold">{threshold.to}</strong>
          </span>
        </Change>
      ) : null}
    </ul>
  );
}

/** What the change will do beyond the registry. Nothing is drawn when there is nothing to say. */
export function Warnings({ warnings }: { warnings: RegistryWarning[] }) {
  if (warnings.length === 0) return null;
  return (
    <Notice aria-label="Consequences of this change">
      <strong className="font-semibold">Before you sign, know what this does.</strong>
      <ul className="mt-2 grid list-disc gap-1.5 pl-5">
        {warnings.map((warning) => (
          <li key={warning.code}>{warning.message}</li>
        ))}
      </ul>
    </Notice>
  );
}

/** Said on every registry update screen: the demo's three admin keys are all the team's. */
export function DemoGovernanceNote() {
  return (
    <p className="max-w-[72ch] text-sm text-muted">
      In this demo the team holds every admin key. The threshold shows how a consortium would govern the
      registry; it is not decentralised governance today.
    </p>
  );
}
