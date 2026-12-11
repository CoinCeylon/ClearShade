import { Badge } from "@clearshade/ui";
import Link from "next/link";

import { ExplorerLink } from "@/components/explorer-link";
import type { ActivityEvent } from "@/lib/api/exporter";
import { config } from "@/lib/config";
import { formatDateTime } from "@/lib/format";

/*
 * The exporter's activity, one row per event: when, what in a sentence, where the record lives,
 * and the transaction when there is one (DESIGN §11.1 "Activity timeline"). Used by the dashboard
 * for everything and by a title's page for that title.
 */

/**
 * The same events when the feed has no bill number. The platform's feed never carries one;
 * the stand-in does, and then `SENTENCE` is used instead.
 */
const WITHOUT_BILL: Record<string, string> = {
  "title.issued": "A title was issued",
  "title.transferred": "A title was transferred to a new holder",
  "title.pledged": "A title was pledged to a lender",
  "title.pledge_released": "A pledge was released",
  "title.enforced": "A lender enforced a pledge",
  "title.listed": "A title was listed for sale",
  "title.listing_cancelled": "A listing was cancelled",
  "title.sold": "A title was sold",
  "title.surrender_requested": "Surrender was requested",
  "title.surrendered": "A title was surrendered to the carrier",
  "check.completed": "A document check was completed",
  "financing_request.sent": "A financing request was sent",
  "financing_request.declined": "A financing request was declined",
  "listing.proposed": "A sale was proposed to the lender",
  "listing.funds_confirmed": "You confirmed the funds received",
};

/** What happened, in a sentence. An event type that is not here is left out of the list. */
const SENTENCE: Record<string, (bill: string) => string> = {
  "title.issued": (bill) => `Title issued for ${bill}`,
  "title.transferred": (bill) => `Title for ${bill} transferred to a new holder`,
  "title.pledged": (bill) => `Title for ${bill} pledged to a lender`,
  "title.pledge_released": (bill) => `Pledge released on the title for ${bill}`,
  "title.enforced": (bill) => `The lender enforced the pledge on the title for ${bill}`,
  "title.listed": (bill) => `Title for ${bill} listed for sale`,
  "title.listing_cancelled": (bill) => `Listing cancelled for ${bill}`,
  "title.sold": (bill) => `Title for ${bill} sold`,
  "title.surrender_requested": (bill) => `Surrender requested for ${bill}`,
  "title.surrendered": (bill) => `Title for ${bill} surrendered to the carrier`,
  "check.completed": (bill) => `Document check completed for ${bill}`,
  "financing_request.sent": (bill) => `Financing request sent for ${bill}`,
  "financing_request.declined": (bill) => `Financing request declined for ${bill}`,
  "listing.proposed": (bill) => `Sale of the title for ${bill} proposed to the lender`,
  "listing.funds_confirmed": (bill) => `You confirmed the funds received for ${bill}`,
};

export type KnownEvent = { event: ActivityEvent; sentence: string };

/** The events this app has words for, each with its sentence. */
export function knownEvents(events: ActivityEvent[]): KnownEvent[] {
  return events.flatMap((event) => {
    const sentence = event.blNumber
      ? SENTENCE[event.type]?.(`bill ${event.blNumber}`)
      : WITHOUT_BILL[event.type];
    return sentence ? [{ event, sentence }] : [];
  });
}

const linkClass = "rounded-sm font-medium text-ink underline underline-offset-4";

export function ActivityList({
  events,
  linkToTitle,
}: {
  events: KnownEvent[];
  /** Whether each sentence leads to its title. Off on the title's own page. */
  linkToTitle: boolean;
}) {
  return (
    <ol>
      {events.map(({ event, sentence }) => (
        <li
          key={event.id}
          className="grid items-center gap-x-6 gap-y-1.5 border-t border-line/70 py-3 sm:grid-cols-[13rem_minmax(0,1fr)_auto]"
        >
          <time dateTime={event.at} className="text-muted">
            {formatDateTime(event.at)}
          </time>
          <p>
            {linkToTitle && event.titleId ? (
              <Link href={`/exporter/titles/${event.titleId}`} className={linkClass}>
                {sentence}
              </Link>
            ) : (
              sentence
            )}
          </p>
          {/* A transaction is public on Cardano. Everything else is the platform's own record. */}
          <p className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
            {event.txHash ? (
              <>
                <Badge tone="cardano">Public on Cardano</Badge>
                <ExplorerLink href={config.cardanoTxUrl(event.txHash)}>
                  View transaction<span className="sr-only">: {sentence}</span>
                </ExplorerLink>
              </>
            ) : (
              <Badge tone="offchain">Off-chain</Badge>
            )}
          </p>
        </li>
      ))}
    </ol>
  );
}
