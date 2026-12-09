import { redirect } from "next/navigation";

/** The site has no landing page of its own: sign-in sends a signed-in user on to their portal. */
export default function Home(): never {
  redirect("/sign-in");
}
