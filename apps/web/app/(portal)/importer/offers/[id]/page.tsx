import { OfferStatusScreen } from "./offer-status";

export const metadata = { title: "Offer status" };

export default async function OfferStatusPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <OfferStatusScreen id={id} />;
}
