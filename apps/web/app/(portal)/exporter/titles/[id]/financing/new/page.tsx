import { FinancingForm } from "./financing-form";

export const metadata = { title: "Request financing" };

export default async function FinancingRequestPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <FinancingForm id={id.toLowerCase()} />;
}
