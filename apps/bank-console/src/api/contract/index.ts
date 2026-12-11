/*
 * Every call the console makes to its bank node, in one place and without React.
 *
 * `CONSOLE_CALLS` names each one. The screens reach the node only through these functions
 * (test/contract.test.ts fails on a request made any other way), so the list is complete. Two
 * tests drive it end to end and fail when an answer does not parse or a call is left out:
 *
 *   apps/bank-node/test/console-contract.test.ts   the real bank node
 *   apps/bank-console/test/stand-in-contract.test.ts   the stand-in of dev/
 *
 * So the node, the stand-in and the console cannot drift apart without a test saying so.
 */
import { fetchConfig } from "./config.js";
import { approveRequest, declineRequest, fetchDueDiligence, fetchInbox, fetchSaga } from "./financing.js";
import {
  acknowledgeAlert,
  checkShipment,
  enforceLoan,
  fetchAlerts,
  fetchClaims,
  fetchLoan,
  fetchPortfolio,
  releaseClaim,
  renewClaim,
} from "./loans.js";
import {
  approveListing,
  cancelListing,
  confirmPayment,
  fetchListings,
  fetchModeASales,
  signRelease,
} from "./sales.js";
import { fetchSession, signIn, signOut } from "./session.js";

export * from "./config.js";
export * from "./financing.js";
export * from "./loans.js";
export * from "./sales.js";
export * from "./session.js";
export * from "./tx.js";
export {
  api,
  isOwnApiPath,
  NotOwnNodeError,
  post,
  setCsrfToken,
  withSignal,
  type ApiInit,
} from "../client.js";
export { ApiError, explainError, explainProblem, NetworkError, ProblemSchema } from "../problem.js";

/** Each call by a name, with the method and the path as the node routes it. */
export const CONSOLE_CALLS = {
  config: { call: fetchConfig, route: "GET /api/config" },
  me: { call: fetchSession, route: "GET /api/me" },
  signIn: { call: signIn, route: "POST /api/auth/sign-in" },
  signOut: { call: signOut, route: "POST /api/auth/sign-out" },
  inbox: { call: fetchInbox, route: "GET /api/inbox" },
  dueDiligence: { call: fetchDueDiligence, route: "GET /api/inbox/:id/due-diligence" },
  approve: { call: approveRequest, route: "POST /api/inbox/:id/approve" },
  decline: { call: declineRequest, route: "POST /api/inbox/:id/decline" },
  saga: { call: fetchSaga, route: "GET /api/sagas/:id" },
  portfolio: { call: fetchPortfolio, route: "GET /api/portfolio" },
  loan: { call: fetchLoan, route: "GET /api/loans/:id" },
  enforce: { call: enforceLoan, route: "POST /api/loans/:id/enforce" },
  checkShipment: { call: checkShipment, route: "POST /api/shipments/check" },
  claims: { call: fetchClaims, route: "GET /api/claims" },
  renewClaim: { call: renewClaim, route: "POST /api/claims/:id/renew" },
  releaseClaim: { call: releaseClaim, route: "POST /api/claims/:id/release" },
  alerts: { call: fetchAlerts, route: "GET /api/alerts" },
  acknowledgeAlert: { call: acknowledgeAlert, route: "POST /api/alerts/:id/ack" },
  listings: { call: fetchListings, route: "GET /api/listings/pending" },
  approveListing: { call: approveListing, route: "POST /api/listings/:id/approve" },
  cancelListing: { call: cancelListing, route: "POST /api/listings/:id/cancel" },
  modeASales: { call: fetchModeASales, route: "GET /api/mode-a" },
  confirmPayment: { call: confirmPayment, route: "POST /api/mode-a/:id/confirm-payment" },
  signRelease: { call: signRelease, route: "POST /api/mode-a/:id/sign-release" },
} as const;

export type ConsoleCallName = keyof typeof CONSOLE_CALLS;

/** The route of a request, as CONSOLE_CALLS writes it: the method, and the path with IDs as `:id`. */
export function routeOf(method: string, path: string): string {
  const pattern = (path.split("?")[0] ?? "").replace(
    /^(\/api\/(?:inbox|sagas|loans|claims|alerts|listings|mode-a))\/(?!pending$|pending\/)[^/]+/,
    "$1/:id",
  );
  return `${method.toUpperCase()} ${pattern}`;
}
