import { PayScreen } from "./pay-screen";

export const metadata = { title: "Pay and receive title" };

export default async function PayPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <PayScreen id={id} />;
}
