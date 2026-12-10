#!/usr/bin/env python3
"""Builds docs/pitch/clearshade-pitch.pdf, the ClearShade pitch deck (#54).

The deck is 13 slides, drawn as SVG and joined into one PDF by rsvg-convert. The words and the
layout are both in this file, so a change to the pitch is a change here and a new build.

Needs: Python 3 with Pillow (to measure text), rsvg-convert (librsvg 2.52 or later) and the
Instrument Sans font, the typeface of the web app (SIL Open Font License). The font is not kept
in this repository. Download InstrumentSans[wdth,wght].ttf from
https://github.com/google/fonts/tree/main/ofl/instrumentsans and pass its folder:

    python3 docs/pitch/build_deck.py --fonts /path/to/folder

Colours are the tokens of packages/ui (tokens.css): near-black on white, leaf green for the
brand, and the three privacy colours of the diagrams. Blue is public on Cardano, violet is
private on Midnight, grey is off-chain.

Every claim on a slide must match the README and its Demo limits. Prices are assumptions and
are marked so. Roadmap items are labelled as roadmap.
"""

from __future__ import annotations

import argparse
import html
import os
import re
import subprocess
import sys
import tempfile
from functools import lru_cache
from pathlib import Path

from PIL import ImageFont

ROOT = Path(__file__).resolve().parents[2]
OUT = ROOT / "docs/pitch/clearshade-pitch.pdf"
ARCHITECTURE = ROOT / "docs/images/architecture.svg"

W, H = 1920, 1080
LEFT, RIGHT = 150, 1770
FAMILY = "Instrument Sans"

INK = "#0e0f14"
MUTED = "#5a5f6e"
LINE = "#e2e4ea"
WASH = "#f4f5f7"
BRAND = "#2f7d06"
DANGER = "#c2341c"
CARDANO = "#1e40af"
MIDNIGHT = "#6d28d9"
OFFCHAIN = "#475569"

FONT_FILE: Path | None = None
TOTAL = 13


@lru_cache(maxsize=None)
def font(size: int, weight: int) -> ImageFont.FreeTypeFont:
    assert FONT_FILE is not None
    face = ImageFont.truetype(str(FONT_FILE), size)
    face.set_variation_by_axes([100, weight])  # width, weight
    return face


def width_of(text: str, size: int, weight: int) -> float:
    return font(size, weight).getlength(text)


def wrap(text: str, size: int, weight: int, max_width: float) -> list[str]:
    """Breaks text at spaces into lines no wider than max_width. A newline forces a break."""
    lines: list[str] = []
    for paragraph in text.split("\n"):
        line = ""
        # Only at plain spaces: a no-break space keeps "Mode A" together.
        for word in filter(None, paragraph.split(" ")):
            candidate = f"{line} {word}".strip()
            if line and width_of(candidate, size, weight) > max_width:
                lines.append(line)
                line = word
            else:
                line = candidate
        lines.append(line)
    return lines


class Slide:
    def __init__(self, number: int) -> None:
        self.number = number
        self.parts: list[str] = [f'<rect width="{W}" height="{H}" fill="#ffffff"/>']

    def add(self, svg: str) -> None:
        self.parts.append(svg)

    def text(
        self,
        x: float,
        y: float,
        text: str,
        size: int = 32,
        weight: int = 400,
        fill: str = INK,
        max_width: float | None = None,
        leading: float = 1.36,
        anchor: str = "start",
    ) -> float:
        """Draws wrapped text with its top edge at y. Returns the y just under the block."""
        text = text.replace("Mode A", "Mode\u00a0A").replace("Mode B", "Mode\u00a0B")
        lines = wrap(text, size, weight, max_width) if max_width else text.split("\n")
        for index, line in enumerate(lines):
            baseline = y + size * 0.8 + index * size * leading
            self.add(
                f'<text x="{x:.1f}" y="{baseline:.1f}" font-family="{FAMILY}" font-size="{size}" '
                f'font-weight="{weight}" fill="{fill}" text-anchor="{anchor}">{html.escape(line)}</text>'
            )
        return y + len(lines) * size * leading

    def rule(self, x1: float, y: float, x2: float, colour: str = LINE, thickness: float = 2) -> None:
        self.add(
            f'<line x1="{x1:.1f}" y1="{y:.1f}" x2="{x2:.1f}" y2="{y:.1f}" stroke="{colour}" '
            f'stroke-width="{thickness}"/>'
        )

    def bar(self, x: float, y: float, height: float, colour: str, thickness: float = 8) -> None:
        self.add(f'<rect x="{x:.1f}" y="{y:.1f}" width="{thickness}" height="{height:.1f}" fill="{colour}"/>')

    def headline(self, text: str, lede: str | None = None, size: int = 68) -> float:
        y = self.text(LEFT, 112, text, size=size, weight=600, max_width=1480, leading=1.14)
        if lede:
            y = self.text(LEFT, y + 22, lede, size=34, fill=MUTED, max_width=1400)
        return y

    def footer(self, note: str | None = None) -> None:
        self.rule(LEFT, 992, RIGHT)
        self.text(LEFT, 1012, "ClearShade", size=22, weight=600)
        if note:
            self.text(LEFT + 170, 1012, note, size=22, fill=MUTED)
        self.text(RIGHT, 1012, f"{self.number} of {TOTAL}", size=22, fill=MUTED, anchor="end")

    def svg(self) -> str:
        return (
            f'<svg xmlns="http://www.w3.org/2000/svg" width="{W}" height="{H}" viewBox="0 0 {W} {H}">'
            + "".join(self.parts)
            + "</svg>"
        )


Cell = str | tuple[str, int, str]  # text, or (text, weight, colour)


def table(
    slide: Slide,
    y: float,
    widths: list[int],
    header: list[str] | None,
    rows: list[list[Cell]],
    size: int = 28,
    pad: int = 20,
    gap: int = 44,
    markers: list[str] | None = None,
    x: float = LEFT,
) -> float:
    """A ruled table. `markers` puts a colour bar at the left of each row. Returns the y under it."""
    starts = [x + sum(widths[:index]) + gap * index for index in range(len(widths))]
    right = starts[-1] + widths[-1]
    if header:
        label_size = max(22, round(size * 0.72))
        for start, label in zip(starts, header):
            slide.text(start, y, label, size=label_size, weight=500, fill=MUTED)
        y += label_size * 1.9
    slide.rule(x - (28 if markers else 0), y, right, INK, 2)
    for index, row in enumerate(rows):
        top = y
        bottom = top
        for start, column_width, cell in zip(starts, widths, row):
            text, weight, colour = cell if isinstance(cell, tuple) else (cell, 400, INK)
            bottom = max(
                bottom,
                slide.text(start, top + pad, text, size=size, weight=weight, fill=colour, max_width=column_width),
            )
        y = bottom + pad - size * 0.2
        if markers:
            slide.bar(x - 28, top + pad, y - top - 2 * pad + size * 0.2, markers[index])
        slide.rule(x - (28 if markers else 0), y, right)
    return y


def fit_table(
    slide: Slide,
    y: float,
    widths: list[int],
    header: list[str] | None,
    rows: list[list[Cell]],
    limit: float = 930,
    largest: int = 38,
    smallest: int = 22,
    markers: list[str] | None = None,
) -> float:
    """Draws the table in the largest type that keeps its last rule above `limit`."""
    for size in range(largest, smallest - 1, -1):
        pad = round(size * 0.72)
        if table(Slide(0), y, widths, header, rows, size=size, pad=pad, markers=markers) <= limit:
            return table(slide, y, widths, header, rows, size=size, pad=pad, markers=markers)
    raise SystemExit(f"A table on slide {slide.number} does not fit even at {smallest} px.")


def legend(slide: Slide, y: float, x: float = LEFT) -> None:
    for colour, label in ((CARDANO, "Public on Cardano"), (MIDNIGHT, "Private on Midnight"), (OFFCHAIN, "Off-chain")):
        slide.add(f'<rect x="{x:.1f}" y="{y + 4:.1f}" width="22" height="22" fill="{colour}"/>')
        slide.text(x + 34, y, label, size=22, fill=MUTED)
        x += 34 + width_of(label, 22, 400) + 48


# The slides


def title_slide() -> Slide:
    s = Slide(1)
    s.text(LEFT, 300, "One cargo,\nmany loans", size=148, weight=600, leading=1.02)
    s.text(
        LEFT,
        640,
        "A paper bill of lading can be pledged to several banks at once, "
        "because no bank can see another bank's loans.",
        size=38,
        fill=MUTED,
        max_width=800,
    )
    s.text(
        LEFT,
        850,
        "ClearShade lets a bank check, before it lends, that no other member bank has "
        "financed the shipment, without any bank seeing another's loans.",
        size=30,
        max_width=800,
    )

    # One container, three loan tags. Only the first loan should exist.
    cx, cy, cw, ch = 1090, 560, 680, 300
    for index, (label, colour, dash) in enumerate(
        (("Loan, Bank A", INK, ""), ("Loan, Bank B", DANGER, "10 8"), ("Loan, Bank C", DANGER, "10 8"))
    ):
        tx = cx + 10 + index * 228
        ty = 330 + (index % 2) * 46
        s.add(
            f'<line x1="{tx + 102}" y1="{ty + 76}" x2="{tx + 102}" y2="{cy}" stroke="{colour}" stroke-width="3" '
            f'stroke-dasharray="{dash}"/>'
        )
        s.add(
            f'<rect x="{tx}" y="{ty}" width="204" height="76" rx="10" fill="#ffffff" stroke="{colour}" '
            f'stroke-width="3" stroke-dasharray="{dash}"/>'
        )
        s.text(tx + 102, ty + 24, label, size=26, weight=500, fill=colour, anchor="middle")
    s.add(f'<rect x="{cx}" y="{cy}" width="{cw}" height="{ch}" rx="8" fill="{WASH}" stroke="{INK}" stroke-width="4"/>')
    for rib in range(1, 17):
        rx = cx + rib * cw / 17
        s.add(f'<line x1="{rx:.1f}" y1="{cy + 22}" x2="{rx:.1f}" y2="{cy + ch - 22}" stroke="{LINE}" stroke-width="6"/>')
    s.add(f'<rect x="{cx + 40}" y="{cy + 104}" width="330" height="92" fill="#ffffff" stroke="{INK}" stroke-width="3"/>')
    s.text(cx + 62, cy + 120, "One bill of lading", size=26, weight=600)
    s.text(cx + 62, cy + 156, "Colombo to Hamburg", size=22, fill=MUTED)
    s.rule(cx - 40, cy + ch + 14, cx + cw + 40, INK, 4)

    s.footer("UniHack 2026. Cardano Preprod and Midnight Preview test networks only.")
    return s


def problem_slide() -> Slide:
    s = Slide(2)
    y = s.headline(
        "Banks lend against a paper document, and cannot see each other's loans",
        "Whoever holds the bill of lading can claim the cargo, so banks lend against it. "
        "It is still mostly paper, couriered between banks over several days.",
    )
    y = fit_table(
        s,
        y + 50,
        [520, 1056],
        None,
        [
            [("About US$3.85 billion", 600, INK), "Owed to 23 banks when Hin Leong failed in Singapore in 2020."],
            [("The same stock, many loans", 600, INK), "Qingdao, 2014: one stock of metal was pledged to several lenders at once."],
            [
                ("Slow or refused finance", 600, INK),
                "Banks respond by checking slowly, charging more, or refusing small exporters, "
                "such as Sri Lankan tea and apparel exporters.",
            ],
            [
                ("Paper stays", 600, INK),
                "Sri Lankan banks do not accept electronic bills of lading for trade finance today (UN ESCAP, 2026).",
            ],
        ],
        limit=890,
    )
    s.text(LEFT, y + 24, "Fraud figures are approximate, from public reporting.", size=24, fill=MUTED)
    s.footer()
    return s


def solution_slide() -> Slide:
    s = Slide(3)
    y = s.headline("What ClearShade does")
    y = fit_table(
        s,
        y + 44,
        [440, 1136],
        None,
        [
            [
                ("A title from an approved carrier", 600, INK),
                "Only an approved shipping line can issue a title. Each title is one token, held by a "
                "contract that records its holder.",
            ],
            [
                ("Pledge lock", 600, INK),
                "A bank that secures its loan with the title locks it to a one-time key. The title cannot "
                "move without the bank, and the bank can take it if the loan is not repaid by the agreed date.",
            ],
            [
                ("Private financing registry", 600, INK),
                "Before lending, a bank checks and registers its claim in one step. Other banks learn only "
                "that the shipment is financed: not by whom, to whom or how much.",
            ],
            [
                ("AI document check", 600, INK),
                "AI reads the trade documents and fixed rules decide pass or fail. The hash of the signed "
                "report is stored with the pledge.",
            ],
            [
                ("Two ways to settle", 600, INK),
                "Mode A: release confirmed by the banks, paid through normal banking. "
                "Mode B: payment and title move in one transaction.",
            ],
        ],
        limit=880,
        markers=[CARDANO, CARDANO, MIDNIGHT, OFFCHAIN, CARDANO],
    )
    legend(s, y + 28)
    s.footer()
    return s


def demo_slide() -> Slide:
    s = Slide(4)
    y = s.headline(
        "The demo: one container, Colombo to Hamburg",
        "A tea exporter sells to an importer in Hamburg. Bank A lends against the shipment. "
        "Then Bank B is asked to lend on the same cargo.",
    )
    steps = [
        ("Issue", "The shipping line issues one title straight into the contract.", CARDANO),
        ("Document check", "The exporter uploads the documents. The check returns a signed report.", OFFCHAIN),
        ("Financing and pledge", "Bank A registers its claim on Midnight, then pledges the title on Cardano.", MIDNIGHT),
        (
            "Second loan refused",
            'Bank B is told "already financed", with no name. The contract rejects moving the title.',
            MIDNIGHT,
        ),
        ("Settlement", "The importer pays. Bank A is repaid first, and the title moves to the importer.", CARDANO),
        ("Close-out", "The importer surrenders the title to the shipping line. The token is retired.", CARDANO),
    ]
    top = y + 50
    column = 510
    for index, (name, body, colour) in enumerate(steps):
        x = LEFT + (index % 3) * (column + 45)
        row_y = top + (index // 3) * 270
        s.rule(x, row_y, x + column, colour, 6)
        s.text(x, row_y + 26, f"{index + 1}", size=34, weight=600, fill=colour)
        s.text(x + 48, row_y + 26, name, size=34, weight=600)
        s.text(x, row_y + 86, body, size=29, fill=MUTED, max_width=column)
    legend(s, 930)
    s.text(RIGHT, 930, "Video link: to be added at submission.", size=22, fill=MUTED, anchor="end")
    s.footer()
    return s


def why_chains_slide() -> Slide:
    s = Slide(5)
    y = s.headline(
        "Why a blockchain, and why two",
        "Banks, shipping lines and traders compete. None of them will let a rival run the "
        "database that decides who owns the cargo.",
    )
    y = fit_table(
        s,
        y + 44,
        [500, 470, 518],
        ["What is needed", "Why a shared database is not enough", "What does it"],
        [
            [
                "A title only an approved carrier can issue, whose holder anyone can check",
                "Whoever runs the database can edit it",
                ("Cardano: a minting policy for approved carriers, and a public verify page", 500, CARDANO),
            ],
            [
                "A pledged title must not move without the lender",
                "An operator can change or skip its own rules",
                ("Cardano: the contract rejects the transaction", 500, CARDANO),
            ],
            [
                "Payment and title change hands together",
                "It needs a trusted escrow agent",
                ("Cardano: one transaction pays every party and moves the title", 500, CARDANO),
            ],
            [
                "Banks see that a shipment is financed, not each other's loans",
                "Banks cannot share client data with rivals",
                ("Midnight: zero-knowledge proofs; each bank's data stays in its own node", 500, MIDNIGHT),
            ],
        ],
        limit=880,
    )
    s.text(LEFT, y + 26, "Remove either chain and a core feature stops working.", size=30, weight=600)
    s.footer()
    return s


def reveals_slide() -> Slide:
    s = Slide(6)
    y = s.headline(
        "What each chain reveals",
        "ClearShade is private about who lent what. It is not private about everything.",
    )
    lanes = [
        (
            "Anyone, on Cardano",
            CARDANO,
            [
                "That a title exists, its holder and its status",
                "That a title is pledged",
                "Roughly how long the loan runs",
                "In Mode A, the importer's bank",
                "In Mode B, the payment amounts",
            ],
        ),
        ("Member banks only, on Midnight", MIDNIGHT, ["That a shipment has an active financing claim"]),
        (
            "Only the lending bank",
            OFFCHAIN,
            [
                "Which bank lent, to which client, the amount and the terms",
                "Which bank a title is pledged to. The platform operator that relayed the request knows this too",
            ],
        ),
        (
            "Only the parties to the trade",
            OFFCHAIN,
            ["Document contents: on-chain there are only hashes", "In Mode A, the payment amounts"],
        ),
    ]
    top = y + 44
    column = 372
    for index, (name, colour, items) in enumerate(lanes):
        x = LEFT + index * (column + 44)
        s.rule(x, top, x + column, colour, 8)
        item_y = s.text(x, top + 28, name, size=30, weight=600, fill=colour, max_width=column) + 20
        for item in items:
            s.rule(x, item_y, x + column)
            item_y = s.text(x, item_y + 18, item, size=27, max_width=column) + 16
    s.text(LEFT, 928, "Banks that want amounts kept private use Mode A.", size=30, weight=600)
    s.footer()
    return s


def architecture_slide() -> Slide:
    s = Slide(7)
    s.text(LEFT, 70, "Architecture", size=56, weight=600)
    source = ARCHITECTURE.read_text()
    match = re.match(r"\s*<svg\b([^>]*)>(.*)</svg>\s*$", source, re.S)
    if not match:
        raise SystemExit(f"{ARCHITECTURE} is not a single <svg> element.")
    attributes, inner = match.groups()
    view = re.search(r'viewBox="([^"]+)"', attributes)
    family = re.search(r'font-family="([^"]+)"', attributes)
    if not view:
        raise SystemExit(f"{ARCHITECTURE} has no viewBox.")
    _, _, vw, vh = (float(value) for value in view.group(1).split())
    height = 800
    width = height * vw / vh
    s.add(
        f'<svg x="{(W - width) / 2:.1f}" y="168" width="{width:.1f}" height="{height}" viewBox="{view.group(1)}" '
        f'font-family="{family.group(1) if family else FAMILY}">{inner}</svg>'
    )
    s.footer("The diagram is docs/images/architecture.svg.")
    return s


def business_slide() -> Slide:
    s = Slide(8)
    y = s.headline(
        "Banks pay, per financed shipment",
        "Banks already pay staff to check documents, and absorb fraud losses. "
        "A fee per shipment is easy to compare with both.",
    )
    y = fit_table(
        s,
        y + 50,
        [470, 620, 442],
        ["Who", "What they pay for", "Assumed price"],
        [
            [("Banks", 600, INK), "The registry check, the pledge and the release", ("US$10–25 per financed shipment", 600, INK)],
            [("Carriers and forwarders", 600, INK), "Issuing a title", ("US$1–3 per title; free in a pilot", 600, INK)],
            [("Exporters and importers", 600, INK), "Nothing directly", "—"],
        ],
        limit=700,
    )
    y = s.text(
        LEFT,
        y + 40,
        "These prices are assumptions. No bank, carrier or exporter has been asked yet: the interviews "
        "that test them have not been held.",
        size=32,
        weight=600,
        fill=DANGER,
        max_width=1500,
    )
    s.text(
        LEFT,
        y + 20,
        "ClearShade runs the platform. A consortium of member banks governs who is a member.",
        size=30,
        fill=MUTED,
        max_width=1500,
    )
    s.footer()
    return s


def pilot_slide() -> Slide:
    s = Slide(9)
    y = s.headline(
        "Pilot: one lane, two banks, one carrier",
        "Tea or apparel from Colombo to the EU, with a carrier or a freight forwarder. "
        "No tokenised money is needed.",
    )
    y = fit_table(
        s,
        y + 50,
        [440, 1136],
        None,
        [
            [
                ("First: the financing check", 600, INK),
                "Each bank calls the registry from its own loan system and lends on its usual documents. "
                "This needs member banks only, and no digital title.",
            ],
            [
                ("Then: titles, with Mode A", 600, INK),
                "The carrier or forwarder issues titles. The importer pays through normal banking and the "
                "banks confirm the release, as in documents against payment today.",
            ],
            [
                ("Kept as it is", 600, INK),
                "The paper bill of lading stays the legal document. Delivery, customs and port release "
                "continue as today.",
            ],
        ],
        limit=880,
        markers=[MIDNIGHT, CARDANO, OFFCHAIN],
    )
    legend(s, y + 30)
    s.footer()
    return s


def roadmap_slide() -> Slide:
    s = Slide(10)
    y = s.headline("Roadmap", "None of this is built. The README lists the limits of the demo in full.")
    y = fit_table(
        s,
        y + 50,
        [560, 1016],
        None,
        [
            [
                ("Mode B with tokenised deposits", 600, INK),
                "The demo settles with a test token that has no value. Real use waits for a regulator to allow tokenised deposits.",
            ],
            [("DCSA PINT interoperability", 600, INK), "Titles that move to and from other electronic bill of lading platforms."],
            [
                ("Keys per container number", 600, INK),
                "Today a forwarder's house bill and the carrier's master bill for the same cargo give two different keys.",
            ],
            [("Pepper rotation", 600, INK), "Replacing the secret that member banks share to compute a shipment's key."],
            [
                ("Users hold their own keys", 600, INK),
                "In the demo a custody service holds the exporter's and the carrier's keys.",
            ],
        ],
        limit=940,
    )
    s.footer()
    return s


def legal_slide() -> Slide:
    s = Slide(11)
    y = s.headline(
        "Legal basis",
        "Research from public sources, read on 10 December 2026. It is not legal advice.",
    )
    y = fit_table(
        s,
        y + 50,
        [440, 1136],
        None,
        [
            [
                ("Where the law provides for it", 600, INK),
                "Singapore adopted the UNCITRAL model law on electronic transferable records (MLETR) in 2021. "
                "The UK passed its own Electronic Trade Documents Act in 2023.",
            ],
            [
                ("Sri Lanka", 600, INK),
                "Has not adopted the MLETR. Its Electronic Transactions Act recognises electronic records in "
                "general, but has no rule that makes holding an electronic record equal to holding a paper bill of lading.",
            ],
            [
                ("So, in a pilot", 600, INK),
                "The financing check does not depend on this. For titles, the paper bill stays the legal "
                "document, and the title is a record that members agree by contract to follow.",
            ],
            [
                ("Existing practice", 600, INK),
                "Mode A follows documents against payment (ICC URC 522). The API follows the style of the "
                "DCSA standards; it is not DCSA-certified.",
            ],
        ],
        limit=940,
    )
    s.footer("Sources: docs/DESIGN.md, section 17.")
    return s


def team_slide() -> Slide:
    s = Slide(12)
    y = s.headline("Team", "Emergence Forge, University of Moratuwa. Built for UniHack 2026.")
    y = fit_table(
        s,
        y + 60,
        [440, 1136],
        None,
        [
            [("Janindu", 600, INK), "Cardano validators, Midnight contract, platform API, bank node and scripts."],
            [("Rivindu", 600, INK), "Web app, bank console, verify page, documents and demo."],
        ],
        limit=640,
    )
    s.text(LEFT, y + 70, "Code: github.com/CoinCeylon/ClearShade", size=36, weight=600)
    s.text(LEFT, y + 130, "Apache 2.0 licence. Test networks only: nothing in the demo has value.", size=30, fill=MUTED)
    s.footer()
    return s


def closing_slide() -> Slide:
    s = Slide(13)
    y = s.headline("One cargo, one loan", size=84)
    blocks = [
        (
            "What each chain reveals",
            "Cardano shows that a title is pledged, and not to whom. Midnight tells member banks that a "
            "shipment is financed, and not by whom.",
        ),
        (
            "Settlement and default",
            "Mode A settles through normal banking, so no tokenised money is needed. If the loan is not "
            "repaid by the agreed date, the lender can take the title.",
        ),
        (
            "Who pays",
            "Banks, per financed shipment. Carriers pay little or nothing in a pilot. Exporters pay nothing. "
            "The prices are assumptions.",
        ),
        (
            "The pilot",
            "Tea or apparel from Colombo to the EU: two banks, and one carrier or forwarder. The financing "
            "check first, then titles with Mode A.",
        ),
    ]
    top = y + 60
    column = 780
    for index, (name, body) in enumerate(blocks):
        x = LEFT + (index % 2) * (column + 60)
        row_y = top + (index // 2) * 330
        s.rule(x, row_y, x + column, INK, 3)
        s.text(x, row_y + 30, name, size=40, weight=600)
        s.text(x, row_y + 100, body, size=32, fill=MUTED, max_width=column)
    s.footer("github.com/CoinCeylon/ClearShade")
    return s


SLIDES = [
    title_slide,
    problem_slide,
    solution_slide,
    demo_slide,
    why_chains_slide,
    reveals_slide,
    architecture_slide,
    business_slide,
    pilot_slide,
    roadmap_slide,
    legal_slide,
    team_slide,
    closing_slide,
]

FONTS_CONF = """<?xml version="1.0"?>
<!DOCTYPE fontconfig SYSTEM "fonts.dtd">
<fontconfig>
  <dir>{fonts}</dir>
  <!-- For the architecture diagram, which names its own fonts. -->
  <dir>/System/Library/Fonts</dir>
  <dir>/Library/Fonts</dir>
  <dir>~/Library/Fonts</dir>
  <dir>/usr/share/fonts</dir>
  <cachedir>{cache}</cachedir>
</fontconfig>
"""


def main() -> None:
    global FONT_FILE
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--fonts", required=True, type=Path, help="folder that holds the Instrument Sans .ttf")
    parser.add_argument("--out", type=Path, default=OUT)
    parser.add_argument("--keep-svg", type=Path, help="also write the slide SVG files to this folder")
    options = parser.parse_args()

    candidates = sorted(options.fonts.glob("InstrumentSans*.ttf"))
    if not candidates:
        sys.exit(f"No InstrumentSans*.ttf in {options.fonts}. See the top of this file.")
    FONT_FILE = candidates[0]
    assert len(SLIDES) == TOTAL

    with tempfile.TemporaryDirectory() as work:
        folder = options.keep_svg or Path(work)
        folder.mkdir(parents=True, exist_ok=True)
        files = []
        for index, build in enumerate(SLIDES, start=1):
            path = folder / f"slide-{index:02}.svg"
            path.write_text(build().svg())
            files.append(str(path))
        config = Path(work) / "fonts.conf"
        config.write_text(FONTS_CONF.format(fonts=options.fonts.resolve(), cache=Path(work) / "cache"))
        environment = {
            **os.environ,
            "PANGOCAIRO_BACKEND": "fc",
            "FONTCONFIG_FILE": str(config),
            # The same bytes for the same slides: no build time in the file.
            "SOURCE_DATE_EPOCH": "0",
        }
        options.out.parent.mkdir(parents=True, exist_ok=True)
        subprocess.run(
            ["rsvg-convert", "-f", "pdf", "-o", str(options.out), *files],
            check=True,
            env=environment,
            stderr=subprocess.DEVNULL,
        )
    print(f"Wrote {options.out} ({TOTAL} slides)")


if __name__ == "__main__":
    main()
