import { PrintSheet } from "./print-sheet";

export const metadata = { title: "Print QR code" };

export default async function PrintTitlePage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <PrintSheet id={id.toLowerCase()} />;
}
