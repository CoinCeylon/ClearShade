# Adoption brief

Why each party in a shipment would use ClearShade, who pays, and how it reaches real use.

The interview findings come from #54 and are **pending**: nothing below has been tested with a bank, a carrier or an exporter yet. Sri Lanka's legal position is in [section 8](#8-legal-basis). Every price and priority below is an **assumption to test**, not validated demand.

## Contents

1. [The short answer](#1-the-short-answer)
2. [Why each party would use it](#2-why-each-party-would-use-it)
3. [The adoption problem](#3-the-adoption-problem)
4. [Rollout in three phases](#4-rollout-in-three-phases)
5. [Primary customer and who pays](#5-primary-customer-and-who-pays)
6. [Operating model and governance](#6-operating-model-and-governance)
7. [Pilot lane](#7-pilot-lane)
8. [Legal basis](#8-legal-basis)
9. [Limits and open questions](#9-limits-and-open-questions)
10. [Sources](#10-sources)

## 1. The short answer

Shipping companies, banks, exporters and importers will not adopt ClearShade because it uses Cardano, Midnight or AI. Each party needs a direct business benefit that holds even if it does not care about blockchain.

> ClearShade helps banks finance genuine shipments with more confidence, helps exporters reach working capital sooner, and lets importers receive cargo rights securely, without asking anyone to replace the systems they already use.

The blockchain parts are how ClearShade delivers this. What customers buy is faster financing, lower verification cost and less fraud risk.

## 2. Why each party would use it

### 2.1 Banks: lower fraud risk and verification cost

| Problem today | What ClearShade gives |
| --- | --- |
| Checking that a bill of lading is genuine | Titles issued and signed by the carrier, which anyone can verify on Cardano |
| Not knowing the same shipment is financed at another bank | The private financing registry on Midnight: a bank learns only whether a claim already exists, not who holds it or for how much |
| Comparing documents by hand | AI-assisted discrepancy checks, with a person making the decision |
| Collateral moved without the lender's consent | The pledge lock: a pledged title cannot be transferred without the lender |
| Keeping financing details confidential | Commitments and salted hashes instead of plain data on chain |
| Uncertainty about settlement | Release of the title tied to payment (Mode A bank-confirmed, or Mode B atomic swap) |

A bank does not need the full title workflow to get value. It keeps its own document examination, fraud checks and collateral, and calls ClearShade once, when it books a loan: is this shipment already financed at another member bank? If not, it registers its claim. A second bank is refused whatever collateral the first bank took ([phase 1](#4-rollout-in-three-phases); DESIGN [§7.4](DESIGN.md#74-claim-only-loans)).

There is precedent for this need. In June 2023 the Association of Banks in Singapore launched its Trade Finance Registry so that banks could detect duplicate financing. In February 2025 it added a real-time bill of lading genuineness check that matches bank-submitted data against carrier data. Market commentary also shows the main weakness of such registries: a duplicate check is only as good as the share of transactions submitted to it.

**Adoption difficulty: high.** Banks need security reviews, regulatory and legal approval, and integration with core systems.

### 2.2 Exporters: money sooner, less paperwork

| Problem today | What ClearShade gives |
| --- | --- |
| Waiting for documents to be examined | AI-assisted document checks |
| Submitting the same documents repeatedly | One verified document set that can be reused across banks |
| Slow financing checks | Faster shipment verification and duplicate-financing checks |
| Delays posting original documents | Digital title transfer |
| Risk of handing over documents before payment | The title is released only against payment |

Example: an exporter needs US$35,000 to buy raw materials for the next order. If its bank verifies the shipment and approves financing in hours instead of days, the exporter gets working capital sooner. That only happens if the bank also shortens its own approval process; ClearShade removes the verification delay, not the credit decision.

The exporter does not care which chains are used. It cares about how fast it gets paid.

**Adoption difficulty: medium**, provided its bank and trading partners accept the system.

### 2.3 Carriers and freight forwarders: less administration

| Problem today | What ClearShade gives |
| --- | --- |
| Printing and handling original documents | Digital title issuance |
| Repeated verification requests from banks | Banks verify carrier-issued records themselves |
| Lost or delayed originals | Controlled digital transfer |
| Checking who may collect the cargo | A verifiable current title holder |
| Disputes about surrender | An auditable surrender history |

Large carriers already offer digital services. Maersk, for example, lets customers with a web bill of lading agreement transfer bill of lading ownership and release cargo electronically on its own site. A digital bill of lading alone is therefore not a reason for a carrier to switch. ClearShade's value to carriers is connecting their existing records to **many banks** and to financing, which a single carrier's portal does not do.

**Adoption difficulty: high.** ClearShade must integrate with carrier systems through an API, not replace them.

### 2.4 Importers: cargo rights soon after payment

| Problem today | What ClearShade gives |
| --- | --- |
| Waiting for original documents to arrive | Immediate digital title transfer |
| Paying before receiving documents | Release of the title tied to payment |
| Cargo arriving before the documents | Documents available as soon as payment settles |
| Storage and demurrage caused by document delays | Fewer document-related delays |
| Unknown pledges over the title | Visible title status and an authorised release |

Example: the cargo reaches Hamburg but the original documents are still in the post. The importer waits and may pay storage or demurrage. With a digital title that the carrier and authorities accept, the importer receives and surrenders the title without waiting for a courier.

UN ESCAP's 2026 case studies of Sri Lankan freight forwarders that piloted electronic bills of lading report faster document transmission and better visibility over document transfer.

**Adoption difficulty: medium**, provided the carrier and the relevant authorities recognise the digital title.

### 2.5 Summary

| Party | Main reason to use ClearShade | Difficulty |
| --- | --- | --- |
| Banks | Less fraud exposure and lower verification cost | High |
| Exporters | Financing and payment sooner | Medium |
| Carriers and forwarders | Less administration and fewer release complications | High |
| Importers | Cargo rights sooner, fewer delay costs | Medium |

## 3. The adoption problem

The full workflow needs all four parties. That creates a chicken-and-egg problem:

- A carrier asks: "Which banks accept your digital title?"
- A bank asks: "Which carriers issue it?"

Evidence from Sri Lanka points the same way. UN ESCAP's April 2026 working paper on early electronic bill of lading adoption, based on interviews with forwarders, shipping lines, exporters, banks and industry associations, finds that the main barriers are **institutional rather than technological**: banks do not accept electronic bills of lading for trade finance, and Customs still relies on paper. It also finds that adoption is limited and driven mostly by global shipping lines. The companion case studies note that adoption among SMEs is at a very early stage.

So ClearShade cannot ask everyone to move at once. It has to be useful to one party, banks, before the others join.

## 4. Rollout in three phases

| Phase | What is used | Who must take part | Needs digital titles |
| --- | --- | --- | --- |
| **1. Financing check** | The private financing registry on Midnight, called from each bank's own loan booking (claim-only loans). The bank confirms documents are genuine through its own process; the AI check and carrier records are optional aids | Member banks | No |
| **2. Digital titles** | Carrier-issued title tokens on Cardano, digital transfer, the pledge lock, Mode A release confirmed through existing bank payments | Member banks and at least one carrier or forwarder | Yes |
| **3. Full digital lifecycle** | Mode B atomic settlement with tokenised deposits where a regulator allows it; digital surrender and cargo release; DCSA PINT interoperability with other platforms | Banks, carriers, importers, and a regulator for tokenised money | Yes |

Notes:

- The hackathon demo shows all three phases. Phases 2 and 3 are presented as capabilities institutions adopt step by step, not as a single migration.
- Phase 1 needs participating banks that register before they lend, and it relies on each bank's own check that the bill of lading is genuine: a forged bill number gives a different key. The duplicate-financing check grows more useful with each bank that joins, as the Singapore registry's experience shows.
- Phase 1 uses the same shipment key and commitments as the later phases (DESIGN [§6.1](DESIGN.md#61-the-shipment-key)), so claims registered in phase 1 carry forward when titles arrive.

## 5. Primary customer and who pays

| Party | Incentive | Priority |
| --- | --- | --- |
| Banks | Lower fraud risk and verification cost | 1 |
| Exporters | Faster financing | 2 |
| Carriers and forwarders | Less administration | 3 |
| Importers | Faster cargo release | 4 |

ClearShade is positioned as **bank-first trade finance infrastructure**, not as another shipping platform. Banks are the most likely paying customers; exporters and importers reach ClearShade through their bank or their carrier.

| Question | Answer (assumption) |
| --- | --- |
| Who pays | Banks, per financed shipment: the registry check, the pledge and the release. Banks already pay staff to check documents and absorb fraud losses, so a per-shipment fee is easy to compare |
| Bank price | US$10–25 per financed shipment |
| Carrier price | US$1–3 per title, free during a pilot |
| Exporters and importers | Pay nothing directly |
| Interview findings | Pending (#54) |

These priorities and prices are our proposed strategy. Interviews with Sri Lankan banks, forwarders and exporters (#54) must test whether they would adopt and pay.

## 6. Operating model and governance

- **Operator:** ClearShade runs the platform API, the web portals and the AI checks.
- **Consortium:** member banks govern membership and the shipment-key pepper through the registry admin multisig (2 of 3 in the demo; separate institutions in production).
- **Onboarding and removal:** a bank is added to or removed from both the Cardano registry and the Midnight member set by the multisig.
- **Register before you lend:** a member bank registers its claim on Midnight before it advances funds. This rule is what makes the duplicate check meaningful.
- **Auditor and disputes:** each claim carries an audit commitment. When a shipment is disputed, the consortium auditor can identify the bank behind the claim without that bank's cooperation, under consortium rules; nobody else learns it. Claims expire by block time and are capped at one year, so a bank cannot block a rival's shipment for ever. Details in DESIGN [§6.5](DESIGN.md#65-expiry-griefing-and-audit) and [§12](DESIGN.md#12-security-and-threat-model).

## 7. Pilot lane

One trade lane: Colombo tea or apparel exports to the EU, with two banks and one carrier or freight forwarder.

- Start with **phase 1** (verification and the duplicate check) at both banks.
- Move to **phase 2 with Mode A** (release confirmed by the importer's bank; no tokenised money needed) once the carrier or forwarder issues titles.
- Then add banks and lanes. Phase 3 waits for regulatory permission for tokenised deposits.

## 8. Legal basis

This section is research from public sources, read on 10 December 2026. It is **not legal advice**. The full note and its sources are in DESIGN [§17](DESIGN.md#17-open-items-to-verify).

- Electronic transferable records are recognised where the law provides for them. Singapore adopted the UNCITRAL Model Law on Electronic Transferable Records (MLETR) in 2021. The UK passed its own Electronic Trade Documents Act in 2023, which UNCITRAL lists as influenced by the Model Law.
- **Sri Lanka has not adopted the MLETR.** Its Electronic Transactions Act, No. 19 of 2006, recognises electronic records in general and does not list bills of lading among its exclusions. But it has no rule that makes holding or transferring an electronic record equal to holding or transferring a paper bill of lading.
- Practice matches the law: the ESCAP working paper finds that Sri Lankan banks do not accept electronic bills of lading for trade finance, that Customs relies on paper, and that stakeholders stay cautious without explicit recognition in statute.
- **For the pilot:** phase 1, the financing check, does not depend on this, because the bank lends on its usual paper documents. In phase 2 the paper bill, or the carrier's own electronic bill, stays the legal document, and the ClearShade title is a record the members agree by contract to follow. A Sri Lankan lawyer must confirm this before real use.
- Mode A follows documents against payment as described in the ICC Uniform Rules for Collections (URC 522).
- The API is inspired by DCSA's electronic bill of lading standards. It is **not** DCSA-certified.

## 9. Limits and open questions

- No customer has validated the priorities or prices yet (#54).
- Carrier integration is simulated in the demo. A real deployment needs a carrier or aggregator API.
- Customs acceptance of digital titles is outside ClearShade's control and is a known barrier in Sri Lanka.
- Mode B needs tokenised deposits, which no regulator in the pilot lane allows today.
- Production gaps are listed in DESIGN [§2.3 Scope](DESIGN.md#23-scope), [§13 Production readiness](DESIGN.md#13-production-readiness) and the README's [Demo limits](../README.md#demo-limits).
- The problem in money and time is set out in the README's [The problem](../README.md#the-problem).

## 10. Sources

- UN ESCAP (2026). [Early adoption of electronic bills of lading: evidence from Sri Lanka](https://www.unescap.org/kp/2026/early-adoption-electronic-bills-lading-evidence-sri-lanka). UNNExT working paper.
- UN ESCAP (2026). [Adopting electronic bills of lading: case studies in Sri Lanka](https://www.unescap.org/kp/2026/adopting-electronic-bills-lading-case-studies-sri-lanka).
- Association of Banks in Singapore. [Trade Finance Registry](https://www.abs.org.sg/industry-guidelines/compliance-and-risk-management/trade-finance-registry).
- Association of Banks in Singapore and SGTraDex (2025). [Trade Finance Registry and SGTraDex launch bill of lading genuineness check](https://abs.org.sg/docs/library/trade-finance-registry-and-sgtradex-further-strengthen-trade-finance-risk-mitigation-with-real-time-bill-of-lading-genuineness-check.pdf).
- Global Trade Review. [Singapore's anti-fraud trade registry eyes expansion](https://www.gtreview.com/news/digital-trade/singapores-anti-fraud-trade-registry-eyes-expansion/).
- Maersk. [How to transfer the bill of lading ownership to another party](https://www.maersk.com/support/faqs/how-to-transfer-the-bill-of-lading-ownership-to-another-party) and [easy online release of cargo to your consignee](https://www.maersk.com/news/articles/2024/05/20/easy-online-release-of-cargo-to-your-consignee).
- Sri Lanka's Electronic Transactions Act, UNCITRAL's MLETR status page and the Singapore and UK Acts: links in DESIGN [§17](DESIGN.md#17-open-items-to-verify).
- Daily FT (Sri Lanka). [Global shipping is going paperless — Sri Lanka risks being left behind on electronic bill of lading](https://www.ft.lk/shippingaviation/Global-shipping-is-going-paperlessSri-Lanka-risks-being-left-behind-on-electronic-Bill-of-Lading/21-785935). Commentary, not an official source.
