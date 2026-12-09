import { Badge, Button, Card, Field, Input, Notice, PrivacyLabel } from "@clearshade/ui";
import { normaliseBlNumber } from "@clearshade/shared";
import { useId, useRef, useState, type FormEvent } from "react";

import { CarrierCode, useCheckShipment, type ShipmentCheck } from "../api/loans";
import { explainError } from "../api/problem";
import { TITLE_STATE_WORDS } from "../financing/words";
import { useFocusOn } from "../focus";
import { formatDateTime, shortId } from "../format";
import { usePageTitle } from "../page-title";

/*
 * "Is this shipment already financed?", asked by carrier and bill number, with or without a title
 * (DESIGN §7.4). The bank's own node computes the shipment key and asks the registry on Midnight.
 *
 * The bill number is typed here and sent in the body of one request to the bank's own node. It is
 * never put in the address, never stored in the browser, and never written to the console's log.
 */

type Errors = { carrierCode?: string; blNumber?: string };

function validBlNumber(value: string): boolean {
  try {
    normaliseBlNumber(value);
    return value.length <= 40;
  } catch {
    return false;
  }
}

export function CheckShipment() {
  usePageTitle("Check a shipment");
  const id = useId();
  const check = useCheckShipment();
  const form = useRef<HTMLFormElement>(null);
  const [carrierCode, setCarrierCode] = useState("");
  const [blNumber, setBlNumber] = useState("");
  const [errors, setErrors] = useState<Errors>({});
  /** What the shown result was asked for, so editing the fields cannot relabel an old answer. */
  const [asked, setAsked] = useState<{ carrierCode: string; blNumber: string } | null>(null);
  const result = useFocusOn<HTMLDivElement>(check.data);

  function submit(event: FormEvent) {
    event.preventDefault();
    const code = carrierCode.trim().toUpperCase();
    const bill = blNumber.trim();
    const found: Errors = {};
    if (!code) found.carrierCode = "Enter the carrier code";
    else if (!CarrierCode.safeParse(code).success)
      found.carrierCode = "Enter the carrier’s registry code: 2 to 10 letters or digits, like SOLU";
    if (!bill) found.blNumber = "Enter the bill of lading number";
    else if (!validBlNumber(bill)) found.blNumber = "Use letters and digits only, up to 40 characters";
    setErrors(found);
    const first = found.carrierCode ? "carrierCode" : found.blNumber ? "blNumber" : null;
    if (first) {
      form.current?.querySelector<HTMLElement>(`#${CSS.escape(`${id}-${first}`)}`)?.focus();
      return;
    }
    const query = { carrierCode: code, blNumber: bill };
    check.mutate(query, { onSuccess: () => setAsked(query) });
  }

  const failure = check.isError ? explainError(check.error) : null;

  return (
    <>
      <div className="grid gap-2">
        <h1 className="type-title text-3xl">Check a shipment</h1>
        <p className="max-w-[70ch] text-muted">
          Ask the financing registry whether any member bank has already lent on a shipment. Works for a paper
          bill of lading as well as for a title on Cardano.
        </p>
      </div>

      <Card aria-labelledby={`${id}-heading`} className="grid gap-4">
        <div className="grid gap-1">
          <h2 id={`${id}-heading`} className="type-title text-xl">
            Shipment
          </h2>
          <p className="flex flex-wrap items-center gap-2 text-sm text-muted">
            <PrivacyLabel kind="private-bank" />
            The bill number goes to your bank’s own node and nowhere else.
          </p>
        </div>
        <form ref={form} noValidate onSubmit={submit} className="grid gap-4">
          <div className="grid gap-4 sm:grid-cols-[12rem_1fr]">
            <Field
              id={`${id}-carrierCode`}
              label="Carrier code"
              error={errors.carrierCode}
              hint="As in the consortium registry, like SOLU"
            >
              <Input
                id={`${id}-carrierCode`}
                value={carrierCode}
                autoComplete="off"
                autoCapitalize="characters"
                spellCheck={false}
                aria-invalid={errors.carrierCode ? true : undefined}
                aria-describedby={`${id}-carrierCode-${errors.carrierCode ? "error" : "hint"}`}
                onChange={(event) => {
                  setCarrierCode(event.target.value);
                  setErrors((current) => ({ ...current, carrierCode: undefined }));
                }}
              />
            </Field>
            <Field
              id={`${id}-blNumber`}
              label="Bill of lading number"
              error={errors.blNumber}
              hint="As printed on the bill. Spaces and dashes do not matter."
            >
              <Input
                id={`${id}-blNumber`}
                value={blNumber}
                autoComplete="off"
                spellCheck={false}
                aria-invalid={errors.blNumber ? true : undefined}
                aria-describedby={`${id}-blNumber-${errors.blNumber ? "error" : "hint"}`}
                onChange={(event) => {
                  setBlNumber(event.target.value);
                  setErrors((current) => ({ ...current, blNumber: undefined }));
                }}
              />
            </Field>
          </div>
          {failure ? (
            <Notice tone="refused" role="alert">
              <p>The shipment was not checked. {failure.message}</p>
              {failure.requestId ? (
                <p className="type-figures mt-1 text-sm text-muted">Request ID: {failure.requestId}</p>
              ) : null}
            </Notice>
          ) : null}
          <div>
            <Button type="submit" busy={check.isPending}>
              {check.isPending ? "Checking" : "Check the shipment"}
            </Button>
          </div>
        </form>
      </Card>

      {check.data && asked ? (
        <div ref={result} tabIndex={-1} className="rounded-panel outline-none">
          <Result check={check.data} asked={asked} />
        </div>
      ) : null}
    </>
  );
}

function Result({
  check,
  asked,
}: {
  check: ShipmentCheck;
  asked: { carrierCode: string; blNumber: string };
}) {
  const { registry, title } = check;
  const financed = registry.result === "already_financed";
  const what = (
    <p className="text-sm text-muted">
      Carrier <span className="type-figures text-ink">{asked.carrierCode}</span>, bill number{" "}
      <span className="type-figures text-ink">{asked.blNumber}</span>
    </p>
  );

  if (!check.carrierRegistered) {
    return (
      <Card aria-labelledby="check-result-heading" className="grid gap-3 border-danger/40">
        <h2 id="check-result-heading" className="type-title text-2xl text-danger">
          This carrier code is not in the consortium registry
        </h2>
        {what}
        <p className="max-w-[60ch]">
          Your node looks a shipment up by its carrier’s registry code and the bill number. Check the code and
          try again.
        </p>
      </Card>
    );
  }

  return (
    <Card
      aria-labelledby="check-result-heading"
      className={`grid gap-4 ${financed ? "border-danger/40" : registry.result === "free" ? "border-ok/40" : ""}`}
    >
      <div className="grid gap-2">
        <h2
          id="check-result-heading"
          className={`type-title text-2xl ${financed ? "text-danger" : registry.result === "free" ? "text-ok" : ""}`}
        >
          {financed
            ? "Already financed by a member bank"
            : registry.result === "free"
              ? "Not financed"
              : "Your node could not read the financing registry"}
        </h2>
        {what}
        <p className="max-w-[60ch]">
          {financed
            ? "ClearShade cannot tell you which bank."
            : registry.result === "free"
              ? "No member bank has a live claim on this shipment."
              : "The registry on Midnight did not answer. Check again in a moment."}
        </p>
        <p className="flex flex-wrap items-center gap-2 text-sm text-muted">
          <PrivacyLabel kind="private-bank" />
          The registry on Midnight answers yes or no, and nothing else. Checked{" "}
          {formatDateTime(registry.checkedAt)}.
        </p>
      </div>

      <div className="grid gap-2 border-t border-line pt-4">
        <h3 className="font-medium">Title on Cardano</h3>
        {title ? (
          <>
            <p className="flex flex-wrap items-center gap-2">
              <Badge tone={title.state === "active" ? "ok" : "neutral"}>
                {TITLE_STATE_WORDS[title.state]}
              </Badge>
              <span className="type-figures">{shortId(title.titleId)}</span>
              {title.blockHeight !== undefined ? (
                <span className="text-sm text-muted">
                  Read at block {title.blockHeight.toLocaleString("en-GB")}
                </span>
              ) : null}
            </p>
            {financed && title.state === "active" ? (
              <Notice>
                The title is still Active on Cardano. Cardano alone would not have shown that this shipment is
                financed.
              </Notice>
            ) : null}
          </>
        ) : (
          <p>
            No title on Cardano for this bill number. The bill of lading is on paper, or its carrier has not
            issued a title.
          </p>
        )}
        <p className="flex flex-wrap items-center gap-2 text-sm text-muted">
          <PrivacyLabel kind="public-cardano" />
          Read by your node from Cardano, not from the platform.
        </p>
      </div>
    </Card>
  );
}
