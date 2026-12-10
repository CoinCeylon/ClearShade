import { isTitleFilter } from "@/lib/api/titles";

import { TitleList } from "@/components/title-list";

export const metadata = { title: "Titles" };

export default async function CarrierTitlesPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { status } = await searchParams;
  // Anything but a known filter means "All".
  return <TitleList status={isTitleFilter(status) ? status : undefined} />;
}
