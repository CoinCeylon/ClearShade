import { buttonClass } from "@clearshade/ui";
import Link from "next/link";

import { Wordmark } from "@/components/wordmark";

const SECTIONS = [
  { label: "Platform", href: "/#platform" },
  { label: "Privacy", href: "/#privacy" },
  { label: "How it works", href: "/#steps" },
] as const;

/**
 * The top of every public page: the mark, the sections of the home page, and the two ways in.
 * `current` hides the button that would lead to the page already open.
 */
export function SiteHeader({ current }: { current?: "sign-in" | "verify" }) {
  return (
    <header className="mx-auto flex h-20 w-full max-w-[82rem] items-center gap-6 px-5 sm:px-10">
      <Link href="/" className="rounded-control" aria-label="ClearShade, home">
        <Wordmark />
      </Link>

      <nav aria-label="Sections" className="mx-auto hidden md:block">
        <ul className="flex items-center gap-9 text-[0.9375rem] font-medium">
          {SECTIONS.map((section) => (
            <li key={section.href}>
              <Link href={section.href} className="rounded-sm text-ink transition-colors hover:text-muted">
                {section.label}
              </Link>
            </li>
          ))}
        </ul>
      </nav>

      <div className="ml-auto flex items-center gap-2 md:ml-0">
        {current === "verify" ? null : (
          <Link
            href="/verify"
            className={buttonClass("secondary", "md", current === "sign-in" ? "" : "max-sm:hidden")}
          >
            Verify a title
          </Link>
        )}
        {current === "sign-in" ? null : (
          <Link href="/sign-in" className={buttonClass("primary", "md")}>
            Sign in
          </Link>
        )}
      </div>
    </header>
  );
}
