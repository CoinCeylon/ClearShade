import { ConfirmFunds } from "./confirm-funds";

export const metadata = { title: "Confirm funds received" };

export default async function ConfirmFundsPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <ConfirmFunds id={id} />;
}
