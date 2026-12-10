import { SurrenderScreen } from "./surrender-screen";

export const metadata = { title: "Surrender title" };

export default async function SurrenderPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <SurrenderScreen id={id} />;
}
