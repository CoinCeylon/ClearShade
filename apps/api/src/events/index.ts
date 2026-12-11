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
/** Whose key a key hash is: custody's public entry answers, with the organisation's ID and nothing of the key. */
export { organisationOfKeyHash } from "../custody/index.js";
