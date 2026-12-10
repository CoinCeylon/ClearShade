import { CheckReportView } from "./report-viewer";

export const metadata = { title: "Document check" };

export default async function CheckPage({ params }: { params: Promise<{ id: string; checkId: string }> }) {
  const { id, checkId } = await params;
  return <CheckReportView id={id.toLowerCase()} checkId={checkId} />;
}
