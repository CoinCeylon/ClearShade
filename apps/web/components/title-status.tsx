import { Badge, type BadgeTone } from "@clearshade/ui";

import type { TitleStatus, TitleSummary } from "@/lib/api/titles";

/* A title's state in words. The colour only repeats what the word says. */

export const STATUS_LABEL: Record<TitleStatus, string> = {
  issuing: "Being issued",
  active: "Active",
  pledged: "Pledged",
  listed: "Listed",
  surrender_requested: "Surrender requested",
  retired: "Retired",
};

const STATUS_TONE: Record<TitleStatus, BadgeTone> = {
  issuing: "neutral",
  active: "ok",
  pledged: "accent",
  listed: "accent",
  surrender_requested: "accent",
  retired: "neutral",
};

/**
 * The status badge, with a second badge when a pledge or a listing is not the main state: a listed
 * title can be pledged too, and a surrender can be asked for on a title that is neither free.
 */
export function TitleStatusBadges({ title }: { title: Pick<TitleSummary, "status" | "pledged" | "listed"> }) {
  const live = title.status !== "retired" && title.status !== "issuing";
  return (
    <span className="inline-flex flex-wrap gap-1.5">
      <Badge tone={STATUS_TONE[title.status]}>{STATUS_LABEL[title.status]}</Badge>
      {live && title.pledged && title.status !== "pledged" ? <Badge tone="accent">Pledged</Badge> : null}
      {live && title.listed && title.status !== "listed" ? <Badge tone="accent">Listed</Badge> : null}
    </span>
  );
}
