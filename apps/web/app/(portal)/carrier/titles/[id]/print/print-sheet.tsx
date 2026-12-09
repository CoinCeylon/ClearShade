"use client";

import { Button, buttonClass, ErrorState, Notice, Skeleton } from "@clearshade/ui";
import Link from "next/link";

import { Hex } from "@/components/facts";
import { PortalPage } from "@/components/page-masthead";
import { QrCode } from "@/components/qr-code";
import { isMissing, NoSuchTitle, useTitle } from "@/components/title-panels";
import { Wordmark } from "@/components/wordmark";
import { explainError } from "@/lib/api/problem";
import { config } from "@/lib/config";
import { verifyLink } from "@/lib/verify/deep-link";

import { CARRIER_TITLES, NO_SUCH_CARRIER_TITLE } from "../title-detail";

/*
 * The label a carrier prints on a bill of lading. Its QR code holds the verify page's address with
 * the title ID and the document salt, and nothing else: never the bill number or its salt
 * (DESIGN §5.4). When printed, the portal's header and menu are left out.
 */
export function PrintSheet({ id }: { id: string }) {
  const title = useTitle(id);

  if (isMissing(id, title.error))
    return <NoSuchTitle backHref={CARRIER_TITLES}>{NO_SUCH_CARRIER_TITLE}</NoSuchTitle>;
  if (title.isError && !title.data) {
    const { message, requestId, retry } = explainError(title.error);
    return (
      <ErrorState
        title="This title could not be loaded"
        message={message}
        requestId={requestId}
        onRetry={retry === "safe" ? () => void title.refetch() : undefined}
      />
    );
  }
  if (!title.data) {
    return (
      <div role="status" className="panel grid justify-items-center gap-4 p-8">
        <span className="sr-only">Loading the title</span>
        <Skeleton className="size-64" />
        <Skeleton className="h-5 w-72" />
      </div>
    );
  }

  const { docSalt, blNumber } = title.data;
  return (
    <PortalPage>
      <div className="flex flex-wrap items-center gap-3 print:hidden">
        <h1 className="type-title mr-auto text-2xl">QR code for bill {blNumber}</h1>
        <Link href={`/carrier/titles/${id}`} className={buttonClass("ghost", "md")}>
          Back to the title
        </Link>
        <Button disabled={!docSalt} onClick={() => window.print()}>
          Print
        </Button>
      </div>

      {title.data.status === "issuing" ? (
        <Notice className="print:hidden">
          This title is not confirmed on Cardano yet. The code already works, but a scan shows the title only
          once the issue is confirmed.
        </Notice>
      ) : null}

      {docSalt ? (
        <section
          aria-label="Label to print"
          className="panel mx-auto grid w-full max-w-md justify-items-center gap-5 p-8 text-center print:max-w-none print:border-0 print:shadow-none"
        >
          <Wordmark />
          <QrCode
            value={verifyLink(config.appUrl, id, docSalt)}
            label="QR code that opens this title on the ClearShade verify page"
            className="w-64 print:w-[70mm]"
          />
          <p className="type-title text-xl">Scan to check this bill against Cardano</p>
          <div className="grid gap-1">
            <p className="text-sm font-medium text-muted">Title ID</p>
            <Hex className="text-[0.8125rem]">{id}</Hex>
          </div>
          <p className="text-sm text-muted">Cardano Preprod test network</p>
        </section>
      ) : (
        <Notice tone="refused" role="alert">
          <strong className="font-semibold">The QR code cannot be made.</strong> The platform did not give
          this title&rsquo;s document salt. It is given only to the carrier that issued the title and to the
          parties to the trade.
        </Notice>
      )}

      <p className="max-w-[64ch] text-sm text-muted print:hidden">
        The code holds the title ID and the document salt, so whoever holds the bill can check its PDF. It
        does not hold the bill number.
      </p>
    </PortalPage>
  );
}
