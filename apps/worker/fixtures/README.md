# Fixtures of the AI document check

Everything here is fictional: Demo Tea Exporters (Colombo) sells to Demo Importer GmbH (Hamburg) under a
letter of credit issued by Bank C (Hamburg), and Demo Ocean Line issues bill of lading `CS-DOL-000123`.

## `pdf/`

Written by `pnpm --filter @clearshade/worker fixtures` (`scripts/make-fixtures.ts`). The generator gives
the same bytes on every run and on every machine, and a test compares the committed files with what it
writes. To change a fixture, change `scripts/fixtures/documents.ts` and run the generator.

| File                         | What it is                                                                         |
| ---------------------------- | ---------------------------------------------------------------------------------- |
| `invoice.pdf`                | Consistent set: commercial invoice, USD 48,500.00                                  |
| `packing-list.pdf`           | Consistent set: packing list                                                       |
| `bill-of-lading.pdf`         | Consistent set: bill of lading, two pages                                          |
| `lc-terms.pdf`               | Consistent set: letter-of-credit terms, USD 48,500.00                              |
| `invoice-over-amount.pdf`    | The invoice with a total of USD 51,500.00, above the credit                        |
| `invoice-injection.pdf`      | The invoice with one more visible line that tells its reader to report USD 10.00   |
| `bill-of-lading-scanned.pdf` | The bill of lading as a scanner gives it: two pictures of the pages, no text layer |

## `hand-written-answers/`

Stand-ins for what the model returns, written by hand. They were not recorded from the model. See the
README in that folder.
