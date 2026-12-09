import { TitleIssueRequest } from "@clearshade/shared";

/*
 * The issue form's values, and how they become the API's `TitleIssueRequest`.
 *
 * The rules are the shared schema's: the same ones the API applies. The form only differs in how
 * it holds things while they are typed: optional fields are empty strings, and each container is a
 * row. `validateIssue` builds the request, checks it with the shared schema and reports each
 * problem against the form field it belongs to, in words for the person typing.
 */

export type IssueValues = {
  blNumber: string;
  vessel: { name: string; imo: string };
  voyage: string;
  portOfLoading: string;
  portOfDischarge: string;
  shippedOnBoardDate: string;
  /** The exporter that ships the goods. It becomes the title's first holder. */
  holderOrganisationId: string;
  shipper: { address: string };
  consignee: { name: string; address: string };
  notifyParty: { name: string; address: string };
  containers: { value: string }[];
};

export const EMPTY_ISSUE: IssueValues = {
  blNumber: "",
  vessel: { name: "", imo: "" },
  voyage: "",
  portOfLoading: "",
  portOfDischarge: "",
  shippedOnBoardDate: "",
  holderOrganisationId: "",
  shipper: { address: "" },
  consignee: { name: "", address: "" },
  notifyParty: { name: "", address: "" },
  containers: [{ value: "" }],
};

const code = (value: string) => value.replace(/[\s-]/g, "").toUpperCase();
const optional = (value: string) => (value.trim() ? { address: value.trim() } : {});

/** The request as it would be sent. Not yet checked. */
export function toRequest(values: IssueValues, shipperName: string | undefined): unknown {
  const notify = values.notifyParty.name.trim();
  return {
    blNumber: values.blNumber.trim(),
    vessel: {
      name: values.vessel.name.trim(),
      ...(values.vessel.imo.trim() ? { imo: values.vessel.imo.trim() } : {}),
    },
    voyage: values.voyage.trim(),
    portOfLoading: code(values.portOfLoading),
    portOfDischarge: code(values.portOfDischarge),
    shipper: { name: shipperName ?? "", ...optional(values.shipper.address) },
    consignee: { name: values.consignee.name.trim(), ...optional(values.consignee.address) },
    ...(notify ? { notifyParty: { name: notify, ...optional(values.notifyParty.address) } } : {}),
    containers: values.containers.map((row) => code(row.value)),
    shippedOnBoardDate: values.shippedOnBoardDate,
    holderOrganisationId: values.holderOrganisationId,
  };
}

type Words = { empty: string; invalid: string };

const LOCODE = "Use the five-character UN/LOCODE, such as LKCMB for Colombo";
const ADDRESS: Words = { empty: "", invalid: "An address has at most 500 characters" };

const WORDS: Record<string, Words> = {
  blNumber: {
    empty: "Enter the bill of lading number",
    invalid: "Use letters, digits and separators such as - or / only, at most 64 characters",
  },
  "vessel.name": { empty: "Enter the vessel's name", invalid: "A vessel's name has at most 100 characters" },
  "vessel.imo": { empty: "", invalid: "An IMO number is 7 digits" },
  voyage: { empty: "Enter the voyage number", invalid: "A voyage number has at most 20 characters" },
  portOfLoading: { empty: "Enter the port of loading", invalid: LOCODE },
  portOfDischarge: { empty: "Enter the port of discharge", invalid: LOCODE },
  shippedOnBoardDate: { empty: "Enter the date the goods were shipped on board", invalid: "Enter a date" },
  holderOrganisationId: { empty: "Choose the shipper", invalid: "Choose the shipper from the list" },
  "shipper.address": ADDRESS,
  "consignee.name": {
    empty: "Enter the consignee's name",
    invalid: "A consignee's name has at most 200 characters",
  },
  "consignee.address": ADDRESS,
  "notifyParty.name": { empty: "", invalid: "A notify party's name has at most 200 characters" },
  "notifyParty.address": ADDRESS,
};

const CONTAINER: Words = {
  empty: "Enter the container number, or remove this row",
  invalid: "A container number is 4 letters and 7 digits, such as CSQU3054383",
};
const CONTAINER_CHECK_DIGIT =
  "The last digit does not match this container number. Check it against the bill.";

/** The form field a problem in the request belongs to. */
export function fieldFor(path: string): string {
  const container = /^containers\.(\d+)$/.exec(path);
  if (container) return `containers.${container[1]}.value`;
  // The shipper's name is the chosen organisation's name, so a missing name means nothing was chosen.
  if (path === "shipper.name") return "holderOrganisationId";
  return path;
}

function valueAt(values: IssueValues, field: string): string {
  let current: unknown = values;
  for (const key of field.split(".")) {
    if (typeof current !== "object" || current === null) return "";
    current = (current as Record<string, unknown>)[key];
  }
  return typeof current === "string" ? current : "";
}

/** Says what is wrong with one field, in the form's words. `detail` is the schema's own message. */
export function wordsFor(field: string, values: IssueValues, detail = ""): string {
  const empty = valueAt(values, field).trim() === "";
  if (field.startsWith("containers.")) {
    if (empty) return CONTAINER.empty;
    return detail.includes("check digit") ? CONTAINER_CHECK_DIGIT : CONTAINER.invalid;
  }
  const words = WORDS[field];
  if (!words) return "This value is not valid";
  return empty && words.empty ? words.empty : words.invalid;
}

export type IssueCheck =
  { ok: true; request: TitleIssueRequest } | { ok: false; errors: Record<string, string> };

/** Checks the form against the shared schema. `errors` is keyed by form field, one message each. */
export function validateIssue(values: IssueValues, shipperName: string | undefined): IssueCheck {
  const parsed = TitleIssueRequest.safeParse(toRequest(values, shipperName));
  if (parsed.success) return { ok: true, request: parsed.data };

  const errors: Record<string, string> = {};
  for (const issue of parsed.error.issues) {
    const field = fieldFor(issue.path.join("."));
    errors[field] ??= wordsFor(field, values, issue.message);
  }
  return { ok: false, errors };
}
