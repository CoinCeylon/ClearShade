import type { Metadata } from "next";

import { TitlePage } from "../title-page";

export const metadata: Metadata = { title: "Verify a title" };

/** What was typed after /verify/, as text. A malformed escape is shown as it came. */
function readSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/** Public page for one title. The ID in the address is checked for form; the chain is read in the browser. */
export default async function VerifyTitlePage({ params }: { params: Promise<{ titleId: string }> }) {
  return <TitlePage typed={readSegment((await params).titleId)} />;
}
