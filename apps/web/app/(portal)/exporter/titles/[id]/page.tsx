import { ExporterTitle } from "./title-detail";

export const metadata = { title: "Title" };

export default async function ExporterTitlePage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <ExporterTitle id={id.toLowerCase()} />;
}
