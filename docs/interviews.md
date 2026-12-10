# Industry interviews

Two or three short interviews to test the assumptions in the [adoption brief](ADOPTION.md): who pays, how much, and what would stop a bank, a forwarder or an exporter from using ClearShade.

## Status

**No interview has been held yet.** This file holds the consent statement, the questions and the format for the notes. The notes and the summary at the end are empty until the team has spoken to real people. Until then every price and priority in the adoption brief and in the pitch is an assumption that nobody outside the team has tested.

Nothing may be written here that was not said in an interview.

## Rules

- **Roles only.** No name of a person, a bank, a carrier, a forwarder or a company, here or in a commit message. Write "trade-finance manager at a commercial bank, Colombo", not who it was.
- **Consent first.** Read the statement below before the first question, and record that the person agreed.
- **No recording** unless the person agrees. A recording is never committed to this repository.
- **Paraphrase.** Write what was said in your own words. Leave out anything that could identify the person or a client: deal sizes, client names, dates of specific cases.
- A person may withdraw afterwards. Then their block is removed from this file.

## Consent statement

Read this aloud, or send it in writing, before the interview:

> We are students building ClearShade for UniHack 2026, a hackathon. ClearShade is a prototype that lets banks check whether a shipment is already financed, without seeing each other's loans. We would like to ask you about ten questions on how this works in practice today. It takes about twenty minutes.
>
> We will take written notes. We will not record unless you agree. We will not write down your name, your employer's name or any client's name. We will publish an anonymised summary of what you said, described only by your role, in a public code repository and in our pitch.
>
> You can skip any question, stop at any time, and ask us afterwards to remove what you said. Do you agree to take part on these terms?

## Questions

### Trade-finance banker

1. How do you check today whether a shipment is already financed by another bank?
2. How long does a document check take, and who does it?
3. Have you seen duplicate financing or altered bills of lading? Please give no names.
4. Would US$10–25 per financed shipment be worth paying for the registry check, the pledge and the release? What would you compare that price with?
5. Could your bank use a release confirmed by the importer's bank (documents against payment, done digitally) before tokenised deposits exist?
6. What would stop your bank from joining a registry run by a consortium of banks?
7. Is it acceptable that a consortium auditor can identify the bank behind a claim when a shipment is disputed?

### Freight forwarder

1. Do you issue house bills of lading? How do they relate to the carrier's master bill for the same cargo?
2. Would you issue titles through an API from your own system?
3. Is US$1–3 per title reasonable, or would you take part only if it were free during a pilot?
4. Which electronic bill of lading platforms or standards do your partners use?

### Exporter

1. How long does it take today to get financing against a shipment?
2. Have you been refused, or charged more, because the bank's checks are slow?
3. Would you use a web portal with a normal login for this?
4. Does it matter to you that the platform's operator knows which bank you asked?

## Notes

One block per interview, in this form:

```text
### Interview N: <role, in general words> (<city>)

- Date:
- Consent recorded: yes
- Recorded: no

Key answers, paraphrased:
- ...

What it changes (pricing, pilot, roadmap):
- ...
```

_No interview yet._

## Summary

To be written after the interviews: which assumptions held, which did not, and what changed in the adoption brief and the pitch because of it.

_Nothing to summarise yet._
