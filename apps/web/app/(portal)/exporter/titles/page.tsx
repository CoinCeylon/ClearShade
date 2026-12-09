import { TitleList } from "@/components/title-list";
import { isTitleFilter } from "@/lib/api/titles";

export const metadata = { title: "Titles" };

export default async function ExporterTitlesPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { status } = await searchParams;
  // Anything but a known filter means "All".
  return <TitleList portal="exporter" status={isTitleFilter(status) ? status : undefined} />;
}
