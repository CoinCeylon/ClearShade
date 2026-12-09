import { buttonClass, PrivacyLabel } from "@clearshade/ui";
import type { Metadata } from "next";
import Link from "next/link";
import type { ReactNode } from "react";

import {
  LegendChip,
  PledgeCard,
  RegistryArt,
  SettlementArt,
  SettlementCard,
  StagesCard,
  TickTile,
  TitleArt,
  TitlesCard,
  TrendCard,
} from "@/components/illustrations";
import { SiteHeader } from "@/components/site-header";
import { CargoArt, SeaLanes, SHIP_HERO, type CargoKind } from "@/components/cargo";
import { Wordmark } from "@/components/wordmark";

export const metadata: Metadata = { title: "ClearShade: one cargo, pledged once" };

/* What the platform is built on. Names only: these are other projects' marks, not partners. */
const BUILT_ON = ["Cardano", "Midnight", "Aiken", "Compact", "Mesh"] as const;

const FEATURES: { title: string; text: string; icon: ReactNode; art: ReactNode }[] = [
  {
    title: "A title that cannot be copied",
    text: "The carrier issues each bill of lading as one token on Cardano. Whoever holds the token holds the cargo.",
    icon: <path d="M4 2.5h5.5L12 5v8.5H4Zm5.5 0V5H12M6 8h4M6 10.5h4" />,
    art: <TitleArt />,
  },
  {
    title: "A private double-financing check",
    text: "Before lending, a bank asks the Midnight registry whether the cargo is already pledged. It learns yes or no, never who lent or how much.",
    icon: (
      <>
        <rect x="3" y="7" width="10" height="6.5" rx="1.5" />
        <path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2" />
      </>
    ),
    art: <RegistryArt />,
  },
  {
    title: "Sale and payment in one step",
    text: "The title and the payment change hands in a single Cardano transaction. Either both happen or neither does.",
    icon: <path d="M2.5 5.5h10m0 0-2.5-2.5m2.5 2.5L10 8M13.5 10.5h-10m0 0L6 8m-2.5 2.5L6 13" />,
    art: <SettlementArt />,
  },
];

/* The same container in each picture: with its bill, under a lock, and leaving the quay. */
const STEPS: { title: string; text: string; art: CargoKind; where: string }[] = [
  {
    title: "Issue",
    text: "The carrier enters the bill of lading and issues its title. A document check compares the PDF with what was entered.",
    art: "issue",
    where: "At the port of loading",
  },
  {
    title: "Finance",
    text: "The exporter asks a member bank to lend. The bank checks the private registry, then the title is locked as its pledge.",
    art: "lock",
    where: "While the cargo is at sea",
  },
  {
    title: "Sell and settle",
    text: "The importer pays and receives the title in one transaction, then surrenders it to the carrier to collect the cargo.",
    art: "lift",
    where: "At the port of discharge",
  },
];

export default function Home() {
  return (
    <div className="overflow-x-clip">
      <SiteHeader />

      <main>
        {/* Headline, then the ship on its disc of water with cards floating round it. */}
        <section aria-labelledby="hero-title">
          <div className="mx-auto grid max-w-[64rem] justify-items-center gap-6 px-5 pt-8 text-center sm:pt-12">
            <h1 id="hero-title" className="type-display text-[clamp(2.5rem,6.6vw,5.25rem)]">
              One cargo, one title, pledged only once
            </h1>
            <p className="max-w-[40rem] text-[1.0625rem] text-muted">
              ClearShade turns a bill of lading into a single title on Cardano, and lets banks check on
              Midnight that a shipment is not already financed, without showing each other their loans.
            </p>
            <div className="mt-1 flex flex-wrap justify-center gap-3">
              <Link href="/sign-in" className={buttonClass("primary", "lg")}>
                Sign in
              </Link>
              <Link href="/verify" className={buttonClass("secondary", "lg")}>
                Verify a title
              </Link>
            </div>
          </div>

          <div className="stage mx-auto mt-6 max-w-[90rem]">
            <div aria-hidden className="stage-glow" />
            <SeaLanes />
            <img
              alt=""
              src={SHIP_HERO.src}
              width={SHIP_HERO.width}
              height={SHIP_HERO.height}
              fetchPriority="high"
              draggable={false}
              className="stage-form"
            />
            <TitlesCard className="top-[5%] left-[9%] -rotate-6 max-lg:hidden" />
            <PledgeCard className="top-[60%] left-[6%] -rotate-12 max-xl:hidden" />
            <StagesCard className="top-[10%] right-[13%] max-lg:hidden" />
            <SettlementCard className="top-[58%] right-[7%] -rotate-[16deg] max-xl:hidden" />
          </div>

          <div className="relative z-10 mx-auto -mt-9 w-[min(56rem,calc(100%-2.5rem))]">
            <div className="panel flex flex-wrap items-center justify-center gap-x-10 gap-y-2 rounded-tile px-8 py-5 shadow-float sm:justify-between">
              <p className="text-sm text-muted">Built on</p>
              <ul className="contents">
                {BUILT_ON.map((name) => (
                  <li key={name} className="text-[1.25rem] font-semibold tracking-[-0.03em] text-ink/85">
                    {name}
                  </li>
                ))}
              </ul>
            </div>
          </div>
        </section>

        {/* One large statement, with small chips floating beside it. */}
        <section id="privacy" aria-labelledby="privacy-title" className="scroll-mt-8 px-5 pt-28 sm:pt-36">
          <div className="relative mx-auto max-w-[46rem]">
            <p className="chip-brand lg:-ml-20">Private by design</p>
            <h2
              id="privacy-title"
              className="type-display mt-2 text-center text-[clamp(2.25rem,5.8vw,4.5rem)]"
            >
              One public title. Every bank&rsquo;s book kept private.
            </h2>
            <TickTile className="-top-6 right-0 rotate-12 max-sm:hidden lg:-right-10" />
            <TrendCard className="top-[58%] -left-28 -rotate-6 max-lg:hidden" />
            <LegendChip tone="ok" className="top-[52%] -right-32 rotate-6 max-lg:hidden">
              Public title
            </LegendChip>
            <LegendChip tone="coral" className="top-[70%] -right-36 rotate-12 max-lg:hidden">
              Private loan
            </LegendChip>
          </div>
          <ul className="mx-auto mt-10 flex max-w-[46rem] flex-wrap justify-center gap-2">
            <li>
              <PrivacyLabel kind="public-cardano" />
            </li>
            <li>
              <PrivacyLabel kind="private-bank" />
            </li>
            <li>
              <PrivacyLabel kind="off-chain" />
            </li>
          </ul>
        </section>

        {/* Three features, each with a picture in a dotted tile. */}
        <section
          id="platform"
          aria-labelledby="platform-title"
          className="mx-auto max-w-[82rem] scroll-mt-8 px-5 pt-28 sm:px-10 sm:pt-36"
        >
          <div className="grid gap-6 lg:grid-cols-[1.15fr_1fr] lg:gap-16">
            <h2 id="platform-title" className="type-display max-w-[16ch] text-[clamp(2rem,4.4vw,3.25rem)]">
              Built for every party to a shipment
            </h2>
            <p className="max-w-[34rem] text-muted lg:pt-3">
              Carriers issue titles, exporters raise finance against them, banks lend without fear that
              another bank already has, and importers pay only when the title is theirs. Each party sees its
              own part, and nothing it should not.
            </p>
          </div>

          <ul className="mt-12 grid gap-x-5 gap-y-12 md:grid-cols-3">
            {FEATURES.map((feature) => (
              <li key={feature.title} className="grid grid-rows-[auto_auto_1fr_auto] gap-3">
                <span aria-hidden className="grid size-11 place-items-center rounded-control bg-wash">
                  <svg
                    viewBox="0 0 16 16"
                    className="size-5"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.3"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    {feature.icon}
                  </svg>
                </span>
                <h3 className="type-title mt-3 text-[1.5rem]">{feature.title}</h3>
                <p className="text-[0.9375rem] text-muted">{feature.text}</p>
                <div className="tile mt-4 h-64 overflow-hidden">{feature.art}</div>
              </li>
            ))}
          </ul>
        </section>

        {/* The three steps, in the order they happen. */}
        <section
          id="steps"
          aria-labelledby="steps-title"
          className="mx-auto max-w-[82rem] scroll-mt-8 px-5 pt-28 pb-24 sm:px-10 sm:pt-36"
        >
          <div className="grid justify-items-center gap-6 text-center">
            <h2 id="steps-title" className="type-display max-w-[14ch] text-[clamp(2.25rem,5.8vw,4.5rem)]">
              Three steps from cargo to cash
            </h2>
            <Link
              href="/sign-in"
              aria-label="Sign in to start"
              className="grid size-14 place-items-center rounded-full bg-coral text-white shadow-float transition-transform hover:translate-y-0.5"
            >
              <svg
                aria-hidden
                viewBox="0 0 16 16"
                className="size-5"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.8"
              >
                <path d="M8 2.5v11m0 0 4.5-4.5M8 13.5 3.5 9" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            </Link>
          </div>

          {/* The steps follow the voyage: a dotted route joins the three places on wide screens. */}
          <ol className="voyage mt-14 grid gap-x-5 gap-y-8 md:grid-cols-3">
            {STEPS.map((step, index) => (
              <li key={step.title} className="grid content-start gap-4">
                <p className="relative grid gap-3 text-sm font-medium text-muted md:justify-items-center">
                  <span aria-hidden className="voyage-stop max-md:hidden" />
                  {step.where}
                </p>
                <div className="tile relative grid h-full content-start overflow-hidden">
                  <span className="type-figures absolute top-6 left-6 grid size-11 place-items-center rounded-full bg-surface text-[0.9375rem] font-semibold shadow-card">
                    {index + 1}
                  </span>
                  <CargoArt kind={step.art} className="mx-auto mt-4 h-60 w-auto" />
                  <div className="grid gap-3 px-7 pb-8">
                    <h3 className="type-title text-[1.5rem]">{step.title}</h3>
                    <p className="text-[0.9375rem] text-muted">{step.text}</p>
                  </div>
                </div>
              </li>
            ))}
          </ol>
        </section>
      </main>

      <footer className="border-t border-line">
        <div className="mx-auto flex max-w-[82rem] flex-wrap items-center justify-between gap-x-10 gap-y-4 px-5 py-8 text-sm text-muted sm:px-10">
          <Wordmark />
          <p className="max-w-[44rem]">
            A UniHack 2026 project. It runs on test networks only: Cardano Preprod and Midnight Preview. The
            cards drawn on this page are illustrations, and their figures are examples.
          </p>
        </div>
      </footer>
    </div>
  );
}
