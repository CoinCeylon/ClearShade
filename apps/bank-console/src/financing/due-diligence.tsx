import { Badge, Card, CardTitle, PrivacyLabel, Table, Td, Th } from "@clearshade/ui";
import type { ReactNode } from "react";

import type { Check, CheckId, CheckResult, DueDiligence, RegistryResult } from "../api/financing";
import { formatDateTime, shortId } from "../format";

/*
 * What the bank's own node checked before anyone decides: the title and the carrier on Cardano,
 * the report's signature, and the one-word answer from the registry on Midnight.
 *
 * The node read all of it itself. Nothing here comes from the platform's database.
 */

const SENTENCES: Record<CheckId, Record<CheckResult, string>> = {
  title_active: {
    pass: "The title is Active on Cardano",
    fail: "The title is not Active on Cardano",
    unknown: "Your node could not read the title from Cardano",
  },
  carrier_registered: {
    pass: "The carrier is in the consortium registry",
    fail: "The carrier is not in the consortium registry",
    unknown: "Your node could not read the consortium registry",
  },
  holder_matches: {
    pass: "The holder on Cardano is the exporter who asked",
    fail: "The holder on Cardano is not the exporter who asked",
    unknown: "Your node could not compare the holder with the exporter",
  },
  bill_number_matches: {
    pass: "The bill number in the request matches the carrier’s commitment on Cardano",
    fail: "The bill number in the request does not match the carrier’s commitment on Cardano",
    unknown: "Your node could not check the bill number against Cardano",
  },
  title_found_by_lookup: {
    pass: "Title found through the member B/L lookup",
    fail: "No title was found for this bill number through the member B/L lookup",
    unknown: "Your node could not reach the member B/L lookup",
  },
  report_signature: {
    pass: "The AI check report is signed by the checker’s key",
    fail: "The signature on the AI check report is not valid",
    unknown: "Your node could not check the signature on the AI check report",
  },
};

const REGISTRY_SENTENCES: Record<RegistryResult["result"], string> = {
  free: "Not financed: no member bank has a live claim on this shipment",
  already_financed: "Already financed by a member bank",
  unknown: "Your node could not read the financing registry on Midnight",
};

const RESULT_WORDS: Record<CheckResult, string> = { pass: "Passed", fail: "Failed", unknown: "Not known" };

/** The result as a word with a mark. The word carries the meaning; the colour repeats it. */
function Result({ result }: { result: CheckResult }) {
  return (
    <Badge tone={result === "pass" ? "ok" : result === "fail" ? "refused" : "neutral"}>
      <span aria-hidden>{result === "pass" ? "✓" : result === "fail" ? "✕" : "?"}</span>
      {RESULT_WORDS[result]}
    </Badge>
  );
}

/** The few facts a check carries, as plain text. */
function facts(check: Check): string[] {
  const list: string[] = [];
  if (check.blockHeight !== undefined)
    list.push(`Read at block ${check.blockHeight.toLocaleString("en-GB")}`);
  if (check.carrierCode) list.push(`Carrier code ${check.carrierCode}`);
  if (check.reportHash) list.push(`Report hash ${shortId(check.reportHash)}`);
  if (check.checkerKey) list.push(`Checker key ${shortId(check.checkerKey)}`);
  return list;
}

function Row({
  result,
  sentence,
  details,
  source,
  checkedAt,
}: {
  result: CheckResult;
  sentence: string;
  details: string[];
  source: ReactNode;
  checkedAt: string;
}) {
  return (
    <tr>
      <Td className="whitespace-nowrap">
        <Result result={result} />
      </Td>
      <Td>
        <p className="font-medium">{sentence}</p>
        {details.length > 0 ? <p className="mt-0.5 text-sm text-muted">{details.join(" · ")}</p> : null}
      </Td>
      <Td>{source}</Td>
      <Td className="whitespace-nowrap text-muted">{formatDateTime(checkedAt)}</Td>
    </tr>
  );
}

/** True when every check passed and the registry says the shipment is free. */
export function allClear(report: DueDiligence): boolean {
  return report.registry.result === "free" && report.checks.every((check) => check.result === "pass");
}

export function DueDiligencePanel({ report }: { report: DueDiligence }) {
  const { registry } = report;
  // The registry's answer is a pass, a refusal or an unknown, like the checks above it.
  const registryResult: CheckResult =
    registry.result === "free" ? "pass" : registry.result === "already_financed" ? "fail" : "unknown";

  return (
    <Card aria-labelledby="due-diligence-heading" className="grid gap-4">
      <div className="grid gap-1">
        <CardTitle id="due-diligence-heading">Due diligence</CardTitle>
        <p className="text-muted">Read by your bank’s own node from both chains, not from the platform.</p>
      </div>
      <Table aria-label="Due-diligence checks">
        <thead>
          <tr>
            <Th>Result</Th>
            <Th>Check</Th>
            <Th>Where it comes from</Th>
            <Th>Checked</Th>
          </tr>
        </thead>
        <tbody>
          {report.checks.map((check) => (
            <Row
              key={check.id}
              result={check.result}
              sentence={SENTENCES[check.id][check.result]}
              details={facts(check)}
              source={
                <PrivacyLabel kind={check.id === "report_signature" ? "off-chain" : "public-cardano"} />
              }
              checkedAt={check.checkedAt}
            />
          ))}
          <Row
            result={registryResult}
            sentence={REGISTRY_SENTENCES[registry.result]}
            // Nothing more is said about a claim: not when it was made, not when it ends.
            details={[]}
            source={<PrivacyLabel kind="private-bank" />}
            checkedAt={registry.checkedAt}
          />
        </tbody>
      </Table>
    </Card>
  );
}
