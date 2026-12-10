import { redirect } from "next/navigation";

/** The carrier portal opens on its titles. */
export default function CarrierPage() {
  redirect("/carrier/titles");
}
