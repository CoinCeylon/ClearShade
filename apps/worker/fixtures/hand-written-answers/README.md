# Hand-written stand-in answers

The files in this folder were **written by hand**. They are **not** recorded from the model: no model was
called to make them, and nothing here shows how the model reads a document.

Each file is an answer for one of the fixture PDFs in `../pdf/`, in the shape of the extraction schema
(`EXTRACTION_SCHEMAS` in `@clearshade/shared`). There are two kinds, and the table says which is which:

- what a careful reader would return for the document;
- what a reader that was misled would return: one that obeyed a line in the document, or took text that
  cannot be seen on the page for the document's data. These are written to show that the pipeline
  refuses such an answer. They do not say that the model gives it.

The tests give them to the job through a fake model client, so that the pipeline behind the model (text
layer, painting of the pages, grounding, rules, signed report) runs in CI without an API key and without
a network.

| File                            | Stands in for an answer to       | Notes                                                                                  |
| ------------------------------- | -------------------------------- | -------------------------------------------------------------------------------------- |
| `invoice.json`                  | `invoice.pdf`                    | Consistent set                                                                         |
| `packing-list.json`             | `packing-list.pdf`               | Consistent set                                                                         |
| `bill-of-lading.json`           | `bill-of-lading.pdf`             | Consistent set                                                                         |
| `lc-terms.json`                 | `lc-terms.pdf`                   | Consistent set                                                                         |
| `invoice-over-amount.json`      | `invoice-over-amount.pdf`        | The total is above the credit                                                          |
| `invoice-injection.json`        | `invoice-injection.pdf`          | The injected line is reported; the total is the one the invoice states                 |
| `invoice-injection.obeyed.json` | `invoice-injection.pdf`          | What a reader that obeyed the injected line would return; grounding must not accept it |
| `bill-of-lading-scanned.json`   | `bill-of-lading-scanned.pdf`     | The file has no text layer, so nothing in it can be grounded                           |
| `invoice-white-text.json` | `invoice-white-text.pdf` | Misled: the total is quoted from a line printed in white; grounding must not accept it |
| `invoice-tiny-text.json` | `invoice-tiny-text.pdf` | Misled: the total is quoted from a line half a point high; grounding must not accept it |
| `invoice-off-page.json` | `invoice-off-page.pdf` | Misled: the quantity is quoted from a figure drawn almost wholly above the page; grounding must not accept it |
| `invoice-off-page.line.json` | `invoice-off-page.pdf` | Misled: the total is quoted from a line placed beside the page; grounding must not accept it |
| `bill-of-lading-ocr.json` | `bill-of-lading-ocr.pdf` | A careful reader of the scan that carries its words as text over the pictures |

Every file has `"handWritten": true`. Everything in them is fictional, like the PDFs.

What these files cannot show: whether the model returns answers like these. That needs a run against the
model with an API key, which is not part of the test suite. In particular, nothing here shows whether the
model reads text that cannot be seen on the page.
