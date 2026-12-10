import { UpdateScreen } from "./update-screen";

export const metadata = { title: "Registry change" };

export default async function RegistryUpdatePage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <UpdateScreen id={id} />;
}
