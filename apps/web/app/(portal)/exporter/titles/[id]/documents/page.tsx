import { TitleDocuments } from "./documents";

export const metadata = { title: "Documents" };

export default async function TitleDocumentsPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <TitleDocuments id={id.toLowerCase()} />;
}
