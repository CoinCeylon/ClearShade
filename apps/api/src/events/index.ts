/** `@clearshade/api/events`: writing the event feed, for the API, the worker's indexer and the AI check. */
export {
  appendEvent,
  appendEvents,
  CHECK_COMPLETED,
  CheckCompletedData,
  EventRefused,
  FINANCING_REQUEST_RECEIVED,
  FinancingRequestReceivedData,
  type EventData,
  type JsonValue,
  type NewEvent,
} from "./append.js";
/** Whose key a key hash is: a custody key's organisation, or the organisation that linked the wallet. Nothing of a key. */
export { organisationOfHolderKey as organisationOfKeyHash } from "../titles/parties.js";
