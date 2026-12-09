import { TitleDetail } from "./title-detail";

export const metadata = { title: "Title" };

export default async function CarrierTitlePage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <TitleDetail id={id.toLowerCase()} />;
}
