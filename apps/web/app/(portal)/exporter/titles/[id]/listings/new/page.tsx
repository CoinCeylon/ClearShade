import { ListingForm } from "./listing-form";

export const metadata = { title: "List for sale" };

export default async function NewListingPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <ListingForm id={id.toLowerCase()} />;
}
