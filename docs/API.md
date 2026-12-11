# API reference

The HTTP interfaces of ClearShade: the platform API, and the API each bank node serves to its own console.

The design is in [DESIGN.md](DESIGN.md) ([§8 Platform API and services](DESIGN.md#8-platform-api-and-services), [§9 Bank node](DESIGN.md#9-bank-node)). This document is the reference. Its two endpoint lists are generated from the OpenAPI documents that the services publish, by `pnpm docs:gen`. Do not edit the text between a `BEGIN GENERATED` and an `END GENERATED` comment by hand.

## State of the build

The lists below are generated from `docs/openapi/platform.json` and `docs/openapi/bank-node.json`. `pnpm docs:openapi` writes both from the running route tables and then runs `pnpm docs:gen`. CI fails when a generated block is out of date.

The web app still contains a stand-in (`apps/web/app/mock-api`) for the case where `NEXT_PUBLIC_API_URL` is unset. With that variable set, the screens call this API.

## Contents

1. [Conventions](#1-conventions)
2. [Who may call what](#2-who-may-call-what)
3. [Platform API](#3-platform-api)
4. [Bank node API](#4-bank-node-api)

## 1. Conventions

These are the decisions of DESIGN [§8.1](DESIGN.md#81-api-style). They hold for the platform API.

| Aspect | Rule |
| --- | --- |
| Base path | Every endpoint is under `/v1` |
| Description | OpenAPI 3.1, served by the API at `/docs` |
| Sign-in, people | Email and password. The session is a secure, httpOnly, SameSite cookie, with a CSRF token for requests that change something. Demo sign-in buttons exist only when `DEMO_MODE=true` |
| Sign-in, systems | API keys per organisation. A key looks like `cs_test_xxxxxxxx`, is stored only as a SHA-256 hash, carries scopes, records when it was last used, and can be revoked |
| Idempotency | An `Idempotency-Key` header is required on every `POST` that builds, signs or submits a transaction. The same key gives the same answer for 24 hours, so a retry cannot build a second transaction |
| Pagination | Cursor-based |
| Rate limits | Per key and per IP address. Stricter on sign-in and on document upload |
| Errors | RFC 9457 problem details, `application/problem+json`, each with a stable `type` URI. A client decides on `type` and `status`, never on the wording |
| Events | A cursor-based event feed, `GET /v1/events`, that bank nodes and simulators poll: title issued, pledged, listed, sold, surrendered; check completed; financing request received. An organisation can also register a signed webhook; the feed stays the source of truth |
| Validation | Request and response shapes are zod schemas shared with the web app |

Resource names follow the style of the DCSA electronic bill of lading API, so that carriers recognise them. The API is DCSA-inspired. It is **not** DCSA-certified.

A problem looks like this. The values are placeholders:

```json
{
  "type": "urn:clearshade:problem:conflict",
  "title": "The title is pledged",
  "status": 409,
  "detail": "A pledged title cannot be transferred without its lender.",
  "instance": "/v1/titles/…/transfer"
}
```

A problem may also carry `requestId`, to quote when reporting it, and `errors`, a list of `{ path, message }` for a request that failed validation.

<!-- BEGIN GENERATED: problem-types -->

From `PROBLEM_TYPES` in `packages/shared`: 27 types. A released type is never renamed.

| Type |
| --- |
| `urn:clearshade:problem:bl-not-found` |
| `urn:clearshade:problem:cancel-listing-first` |
| `urn:clearshade:problem:carrier-not-in-registry` |
| `urn:clearshade:problem:conflict` |
| `urn:clearshade:problem:csrf-failed` |
| `urn:clearshade:problem:dependency-unavailable` |
| `urn:clearshade:problem:documents-missing` |
| `urn:clearshade:problem:forbidden` |
| `urn:clearshade:problem:idempotency-key-required` |
| `urn:clearshade:problem:idempotency-key-reused` |
| `urn:clearshade:problem:idempotency-request-in-progress` |
| `urn:clearshade:problem:insufficient-funds` |
| `urn:clearshade:problem:internal-error` |
| `urn:clearshade:problem:invalid-witness` |
| `urn:clearshade:problem:not-found` |
| `urn:clearshade:problem:not-pledged` |
| `urn:clearshade:problem:not-yet-enforceable` |
| `urn:clearshade:problem:payload-too-large` |
| `urn:clearshade:problem:rate-limited` |
| `urn:clearshade:problem:script-evaluation-failed` |
| `urn:clearshade:problem:sponsor-pool-exhausted` |
| `urn:clearshade:problem:title-state` |
| `urn:clearshade:problem:transaction-expired` |
| `urn:clearshade:problem:transaction-not-signable` |
| `urn:clearshade:problem:unauthenticated` |
| `urn:clearshade:problem:unsupported-media-type` |
| `urn:clearshade:problem:validation-error` |

<!-- END GENERATED: problem-types -->

Test networks only. Examples use placeholders such as `cs_test_xxxxxxxx`; no real key appears in this repository.

## 2. Who may call what

From DESIGN [§8.3](DESIGN.md#83-role-based-access). Every rule is enforced in the API by organisation and role, and checked again on chain by the validators.

| Action | Carrier | Exporter | Importer | Bank node | Admin | Public |
| --- | --- | --- | --- | --- | --- | --- |
| Issue, approve surrender | ✓ | | | | | |
| Upload documents, run check, request finance | | ✓ | | | | |
| Transfer, list, cancel listing, request surrender | | ✓ (holder) | ✓ (holder) | | | |
| Buy | | | ✓ | | | |
| Build pledge, enforce, cancel or release transactions; B/L lookup | | | | ✓ | | |
| Manage members (carriers, banks, organisations) | | | | | ✓ | |
| Manage own organisation's API keys | ✓ (org admin) | ✓ (org admin) | ✓ (org admin) | | ✓ | |
| Verify a title | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |

## 3. Platform API

Served by the platform. Called by the web app, by bank nodes with their API keys, and by carriers' systems.

<!-- BEGIN GENERATED: platform -->

From `docs/openapi/platform.json`: ClearShade platform API 0.1.0, OpenAPI 3.1.0. 54 operations.

### Health

Whether the process is up and its dependencies answer.

#### `GET /healthz`

The process is up. Checks no dependency.

- **Who may call:** Anyone: no authentication
- **Request body:** —

| Status | Meaning | Body |
| --- | --- | --- |
| 200 | The process is up. | object (`application/json`) |
| 500 | The API failed. Quote `requestId` when reporting it. | `ProblemDetails` (`application/problem+json`) |

#### `GET /readyz`

The database, Koios, the proof server and the Midnight indexer answer. A 503 names the checks that failed in `errors`.

- **Who may call:** Anyone: no authentication
- **Request body:** —

| Status | Meaning | Body |
| --- | --- | --- |
| 200 | Every dependency answered. | object (`application/json`) |
| 500 | The API failed. Quote `requestId` when reporting it. | `ProblemDetails` (`application/problem+json`) |
| 503 | A service the API depends on is not available. | `ProblemDetails` (`application/problem+json`) |

### Meta

About the API itself.

#### `GET /v1/ping`

Answers pong. Shows that the API is reachable under /v1.

- **Who may call:** Anyone: no authentication
- **Request body:** —

| Parameter | In | Required | Type | Note |
| --- | --- | --- | --- | --- |
| `echo` | query | no | string | Sent back as it is. |

| Status | Meaning | Body |
| --- | --- | --- |
| 200 | The API is reachable. | object (`application/json`) |
| 400 | The request is not valid: `errors` lists each field. | `ProblemDetails` (`application/problem+json`) |
| 500 | The API failed. Quote `requestId` when reporting it. | `ProblemDetails` (`application/problem+json`) |

### Auth

Sign-in, sign-out and the current session.

#### `GET /v1/auth/session`

Who is signed in, and the CSRF token of this session. 401 if nobody is.

- **Who may call:** `session`
- **Request body:** —

| Status | Meaning | Body |
| --- | --- | --- |
| 200 | The signed-in user. | object (`application/json`) |
| 401 | Sign-in is required. | `ProblemDetails` (`application/problem+json`) |
| 500 | The API failed. Quote `requestId` when reporting it. | `ProblemDetails` (`application/problem+json`) |

#### `POST /v1/auth/sign-in`

Sign in with email and password. Sets the session cookie.

- **Who may call:** Anyone: no authentication
- **Request body:** object (`application/json`)

| Status | Meaning | Body |
| --- | --- | --- |
| 204 | Done. No body. | — |
| 400 | The request is not valid: `errors` lists each field. | `ProblemDetails` (`application/problem+json`) |
| 401 | Sign-in is required. | `ProblemDetails` (`application/problem+json`) |
| 403 | The caller may not do this. | `ProblemDetails` (`application/problem+json`) |
| 429 | Too many requests. `retry-after` says when to try again. | `ProblemDetails` (`application/problem+json`) |
| 500 | The API failed. Quote `requestId` when reporting it. | `ProblemDetails` (`application/problem+json`) |

#### `POST /v1/auth/sign-out`

End the session and clear the cookie. Does nothing if nobody is signed in.

- **Who may call:** `session`
- **Request body:** —

| Status | Meaning | Body |
| --- | --- | --- |
| 204 | Done. No body. | — |
| 403 | The caller may not do this. | `ProblemDetails` (`application/problem+json`) |
| 500 | The API failed. Quote `requestId` when reporting it. | `ProblemDetails` (`application/problem+json`) |

### API keys

Keys for an organisation's own systems.

#### `GET /v1/api-keys`

The organisation's API keys: prefixes, scopes and last use. Never a key itself.

- **Who may call:** `session`
- **Request body:** —

| Parameter | In | Required | Type | Note |
| --- | --- | --- | --- | --- |
| `organisationId` | query | no | string (uuid) | Platform admin only: another organisation. |

| Status | Meaning | Body |
| --- | --- | --- |
| 200 | The organisation's keys. A key itself is never listed. | array of object (`application/json`) |
| 400 | The request is not valid: `errors` lists each field. | `ProblemDetails` (`application/problem+json`) |
| 401 | Sign-in is required. | `ProblemDetails` (`application/problem+json`) |
| 403 | The caller may not do this. | `ProblemDetails` (`application/problem+json`) |
| 500 | The API failed. Quote `requestId` when reporting it. | `ProblemDetails` (`application/problem+json`) |

#### `POST /v1/api-keys`

Make an API key. The key is in the answer once; only its SHA-256 is stored.

- **Who may call:** `session`
- **Request body:** object (`application/json`)

| Status | Meaning | Body |
| --- | --- | --- |
| 201 | The new key. `key` is shown this once and cannot be read again. | object (`application/json`) |
| 400 | The request is not valid: `errors` lists each field. | `ProblemDetails` (`application/problem+json`) |
| 401 | Sign-in is required. | `ProblemDetails` (`application/problem+json`) |
| 403 | The caller may not do this. | `ProblemDetails` (`application/problem+json`) |
| 409 | The request conflicts with the current state. | `ProblemDetails` (`application/problem+json`) |
| 500 | The API failed. Quote `requestId` when reporting it. | `ProblemDetails` (`application/problem+json`) |

#### `POST /v1/api-keys/{id}/revoke`

End an API key. It stops working at once and cannot be restored.

- **Who may call:** `session`
- **Request body:** —

| Parameter | In | Required | Type | Note |
| --- | --- | --- | --- | --- |
| `id` | path | yes | string (uuid) |  |

| Status | Meaning | Body |
| --- | --- | --- |
| 204 | Revoked. No body. | — |
| 400 | The request is not valid: `errors` lists each field. | `ProblemDetails` (`application/problem+json`) |
| 401 | Sign-in is required. | `ProblemDetails` (`application/problem+json`) |
| 403 | The caller may not do this. | `ProblemDetails` (`application/problem+json`) |
| 404 | Nothing has this address or ID. | `ProblemDetails` (`application/problem+json`) |
| 500 | The API failed. Quote `requestId` when reporting it. | `ProblemDetails` (`application/problem+json`) |

### Checks

Trade documents and the AI document check: upload, start, read the signed report.

#### `GET /v1/checker-key`

The AI checker's Ed25519 public key, for display.

- **Who may call:** Anyone: no authentication
- **Request body:** —

| Status | Meaning | Body |
| --- | --- | --- |
| 200 | The checker's public key, for display. A verifier pins the key in its own configuration and does not take it from here. | object (`application/json`) |
| 404 | Nothing has this address or ID. | `ProblemDetails` (`application/problem+json`) |
| 500 | The API failed. Quote `requestId` when reporting it. | `ProblemDetails` (`application/problem+json`) |

#### `GET /v1/checks`

The caller's checks, newest first, without the report.

An exporter sees the checks its organisation ran, with the bill number. A bank sees the checks a financing request to it names, and not the bill number: that stays on the request itself. Nobody else's checks are in the list.

- **Who may call:** `session`; or `apiKey`
- **Request body:** —

| Parameter | In | Required | Type | Note |
| --- | --- | --- | --- | --- |
| `titleId` | query | no | string | Only checks of this title. |

| Status | Meaning | Body |
| --- | --- | --- |
| 200 | The caller's checks, newest first, at most 100. | object (`application/json`) |
| 400 | The request is not valid: `errors` lists each field. | `ProblemDetails` (`application/problem+json`) |
| 401 | Sign-in is required. | `ProblemDetails` (`application/problem+json`) |
| 403 | The caller may not do this. | `ProblemDetails` (`application/problem+json`) |
| 500 | The API failed. Quote `requestId` when reporting it. | `ProblemDetails` (`application/problem+json`) |

#### `GET /v1/checks/{id}`

A check: its status and, once it is completed, the signed report.

For the exporter that ran the check, and for a bank that exporter sent a financing request referencing it. For anyone else the check does not exist. Verify `signature` over `reportHash` with a checker key you pinned yourself.

- **Who may call:** `session`; or `apiKey`
- **Request body:** —

| Parameter | In | Required | Type | Note |
| --- | --- | --- | --- | --- |
| `id` | path | yes | string (uuid) |  |

| Status | Meaning | Body |
| --- | --- | --- |
| 200 | The check. `report`, `reportHash`, `signature`, `publicKey`, `rulesetVersion` and `model` are present once `status` is `completed`. `extraction` is NOT covered by the signature: it says how each document read, shows text that addressed its reader, and text that cannot be seen on the page. | object (`application/json`) |
| 400 | The request is not valid: `errors` lists each field. | `ProblemDetails` (`application/problem+json`) |
| 401 | Sign-in is required. | `ProblemDetails` (`application/problem+json`) |
| 403 | The caller may not do this. | `ProblemDetails` (`application/problem+json`) |
| 404 | Nothing has this address or ID. | `ProblemDetails` (`application/problem+json`) |
| 500 | The API failed. Quote `requestId` when reporting it. | `ProblemDetails` (`application/problem+json`) |

#### `POST /v1/titles/{id}/checks`

Start an AI document check on the latest uploaded document of each type.

Needs an invoice, a packing list, a bill of lading and the letter-of-credit terms, uploaded by the exporter that holds the title. A check is never changed once it has a report: to check again, start a new one.

- **Who may call:** `session`
- **Request body:** —

| Parameter | In | Required | Type | Note |
| --- | --- | --- | --- | --- |
| `id` | path | yes | string |  |

| Status | Meaning | Body |
| --- | --- | --- |
| 202 | The check is queued. Read it with GET /v1/checks/{checkId}. | object (`application/json`) |
| 400 | The request is not valid: `errors` lists each field. | `ProblemDetails` (`application/problem+json`) |
| 401 | Sign-in is required. | `ProblemDetails` (`application/problem+json`) |
| 403 | The caller may not do this. | `ProblemDetails` (`application/problem+json`) |
| 404 | Nothing has this address or ID. | `ProblemDetails` (`application/problem+json`) |
| 409 | The request conflicts with the current state. | `ProblemDetails` (`application/problem+json`) |
| 422 | The request cannot be processed as sent. | `ProblemDetails` (`application/problem+json`) |
| 500 | The API failed. Quote `requestId` when reporting it. | `ProblemDetails` (`application/problem+json`) |
| 503 | A service the API depends on is not available. | `ProblemDetails` (`application/problem+json`) |

#### `GET /v1/titles/{id}/documents`

The latest document of each type uploaded for a title. The holder only.

One row per type, the newest upload of that type. A title this organisation does not hold does not exist. The file stays encrypted: this returns its name, size and hash.

- **Who may call:** `session`
- **Request body:** —

| Parameter | In | Required | Type | Note |
| --- | --- | --- | --- | --- |
| `id` | path | yes | string |  |

| Status | Meaning | Body |
| --- | --- | --- |
| 200 | The latest document of each type this exporter uploaded for the title, in type order. | object (`application/json`) |
| 400 | The request is not valid: `errors` lists each field. | `ProblemDetails` (`application/problem+json`) |
| 401 | Sign-in is required. | `ProblemDetails` (`application/problem+json`) |
| 403 | The caller may not do this. | `ProblemDetails` (`application/problem+json`) |
| 404 | Nothing has this address or ID. | `ProblemDetails` (`application/problem+json`) |
| 500 | The API failed. Quote `requestId` when reporting it. | `ProblemDetails` (`application/problem+json`) |

#### `POST /v1/titles/{id}/documents`

Upload a trade document of a title: the PDF as the request body. It is stored encrypted.

Send the file itself with `Content-Type: application/pdf`, at most 10 MiB. Only the exporter that holds the title may upload. Anything that is not a PDF by its own first bytes is refused with 415.

- **Who may call:** `session`
- **Request body:** —

| Parameter | In | Required | Type | Note |
| --- | --- | --- | --- | --- |
| `type` | query | yes | string | Which of the four trade documents this is. |
| `filename` | query | no | string | The file's name, to show to people. Left out, the type's name is used. |
| `id` | path | yes | string |  |

| Status | Meaning | Body |
| --- | --- | --- |
| 201 | Stored. A later upload of the same type replaces this one for new checks. | object (`application/json`) |
| 400 | The request is not valid: `errors` lists each field. | `ProblemDetails` (`application/problem+json`) |
| 401 | Sign-in is required. | `ProblemDetails` (`application/problem+json`) |
| 403 | The caller may not do this. | `ProblemDetails` (`application/problem+json`) |
| 404 | Nothing has this address or ID. | `ProblemDetails` (`application/problem+json`) |
| 413 | The request body is too large. | `ProblemDetails` (`application/problem+json`) |
| 415 | The content type is not supported. | `ProblemDetails` (`application/problem+json`) |
| 429 | Too many requests. `retry-after` says when to try again. | `ProblemDetails` (`application/problem+json`) |
| 500 | The API failed. Quote `requestId` when reporting it. | `ProblemDetails` (`application/problem+json`) |
| 503 | A service the API depends on is not available. | `ProblemDetails` (`application/problem+json`) |

### Events

The event feed an organisation's systems poll.

#### `GET /v1/events`

The event feed of the caller's organisation, cursor-based. Bank nodes and simulators poll it.

- **Who may call:** `session`; or `apiKey`
- **Request body:** —

| Parameter | In | Required | Type | Note |
| --- | --- | --- | --- | --- |
| `after` | query | no | string | A cursor from an earlier answer. Events after it are returned. Left out: from the beginning. |
| `before` | query | no | string | With `order=desc`: events older than this cursor. Left out: the newest. |
| `limit` | query | no | integer | How many events at most: 1 to 500. |
| `order` | query | no | string | `asc` reads forward from `after`, which is how a node polls. `desc` reads the newest first. |
| `titleId` | query | no | string | Only events about this title. |

| Status | Meaning | Body |
| --- | --- | --- |
| 200 | The caller's organisation's events after the cursor, oldest first. | object (`application/json`) |
| 400 | The request is not valid: `errors` lists each field. | `ProblemDetails` (`application/problem+json`) |
| 401 | Sign-in is required. | `ProblemDetails` (`application/problem+json`) |
| 403 | The caller may not do this. | `ProblemDetails` (`application/problem+json`) |
| 500 | The API failed. Quote `requestId` when reporting it. | `ProblemDetails` (`application/problem+json`) |

#### `GET /v1/webhook-endpoints`

The caller's webhook endpoints. The secret is not included.

- **Who may call:** `session`; or `apiKey`
- **Request body:** —

| Status | Meaning | Body |
| --- | --- | --- |
| 200 | The caller's webhook endpoints. No secret. | object (`application/json`) |
| 401 | Sign-in is required. | `ProblemDetails` (`application/problem+json`) |
| 403 | The caller may not do this. | `ProblemDetails` (`application/problem+json`) |
| 500 | The API failed. Quote `requestId` when reporting it. | `ProblemDetails` (`application/problem+json`) |

#### `POST /v1/webhook-endpoints`

Register a webhook. The secret is in this answer and nowhere else.

- **Who may call:** `session`; or `apiKey`
- **Request body:** object (`application/json`)

| Status | Meaning | Body |
| --- | --- | --- |
| 201 | The endpoint, and its secret. The secret is not stored where a later read can return it. | object (`application/json`) |
| 400 | The request is not valid: `errors` lists each field. | `ProblemDetails` (`application/problem+json`) |
| 401 | Sign-in is required. | `ProblemDetails` (`application/problem+json`) |
| 403 | The caller may not do this. | `ProblemDetails` (`application/problem+json`) |
| 500 | The API failed. Quote `requestId` when reporting it. | `ProblemDetails` (`application/problem+json`) |
| 503 | A service the API depends on is not available. | `ProblemDetails` (`application/problem+json`) |

#### `DELETE /v1/webhook-endpoints/{id}`

Remove a webhook endpoint. Deliveries that were waiting are dropped with it.

- **Who may call:** `session`; or `apiKey`
- **Request body:** —

| Parameter | In | Required | Type | Note |
| --- | --- | --- | --- | --- |
| `id` | path | yes | string (uuid) |  |

| Status | Meaning | Body |
| --- | --- | --- |
| 204 | Removed. No body. | — |
| 401 | Sign-in is required. | `ProblemDetails` (`application/problem+json`) |
| 403 | The caller may not do this. | `ProblemDetails` (`application/problem+json`) |
| 404 | Nothing has this address or ID. | `ProblemDetails` (`application/problem+json`) |
| 500 | The API failed. Quote `requestId` when reporting it. | `ProblemDetails` (`application/problem+json`) |

#### `POST /v1/webhook-endpoints/{id}/rotate-secret`

Replace the secret. The previous one still verifies for 24 hours.

- **Who may call:** `session`; or `apiKey`
- **Request body:** —

| Parameter | In | Required | Type | Note |
| --- | --- | --- | --- | --- |
| `id` | path | yes | string (uuid) |  |

| Status | Meaning | Body |
| --- | --- | --- |
| 200 | The endpoint, and its secret. The secret is not stored where a later read can return it. | object (`application/json`) |
| 401 | Sign-in is required. | `ProblemDetails` (`application/problem+json`) |
| 403 | The caller may not do this. | `ProblemDetails` (`application/problem+json`) |
| 404 | Nothing has this address or ID. | `ProblemDetails` (`application/problem+json`) |
| 500 | The API failed. Quote `requestId` when reporting it. | `ProblemDetails` (`application/problem+json`) |
| 503 | A service the API depends on is not available. | `ProblemDetails` (`application/problem+json`) |

### Titles

Issuing, reading and moving titles.

#### `GET /v1/banks`

The member banks: all of them, or those that can confirm a payment.

`purpose=financing`: every member bank. `purpose=settlement`: the banks whose key on record is a bank in the Cardano registry now, which is what a bank-confirmed sale needs of the buyer's bank.

- **Who may call:** `session`
- **Request body:** —

| Parameter | In | Required | Type | Note |
| --- | --- | --- | --- | --- |
| `purpose` | query | no | string | `settlement`: only banks that are in the Cardano registry now. |

| Status | Meaning | Body |
| --- | --- | --- |
| 200 | Member banks, by name. No key and no address: an ID and a name each. | array of object (`application/json`) |
| 400 | The request is not valid: `errors` lists each field. | `ProblemDetails` (`application/problem+json`) |
| 401 | Sign-in is required. | `ProblemDetails` (`application/problem+json`) |
| 403 | The caller may not do this. | `ProblemDetails` (`application/problem+json`) |
| 500 | The API failed. Quote `requestId` when reporting it. | `ProblemDetails` (`application/problem+json`) |

#### `GET /v1/me/wallet`

The wallet the caller's organisation linked, or null.

- **Who may call:** `session`
- **Request body:** —

| Status | Meaning | Body |
| --- | --- | --- |
| 200 | The wallet the caller's organisation linked, or null. | object (`application/json`) |
| 401 | Sign-in is required. | `ProblemDetails` (`application/problem+json`) |
| 403 | The caller may not do this. | `ProblemDetails` (`application/problem+json`) |
| 500 | The API failed. Quote `requestId` when reporting it. | `ProblemDetails` (`application/problem+json`) |

#### `POST /v1/me/wallet`

Link the wallet: its CIP-8 signature over the link line with the nonce.

- **Who may call:** `session`
- **Request body:** object (`application/json`)

| Status | Meaning | Body |
| --- | --- | --- |
| 200 | The wallet is linked: its key is the organisation's own key from now on. | object (`application/json`) |
| 400 | The request is not valid: `errors` lists each field. | `ProblemDetails` (`application/problem+json`) |
| 401 | Sign-in is required. | `ProblemDetails` (`application/problem+json`) |
| 403 | The caller may not do this. | `ProblemDetails` (`application/problem+json`) |
| 409 | The request conflicts with the current state. | `ProblemDetails` (`application/problem+json`) |
| 422 | The request cannot be processed as sent. | `ProblemDetails` (`application/problem+json`) |
| 500 | The API failed. Quote `requestId` when reporting it. | `ProblemDetails` (`application/problem+json`) |

#### `POST /v1/me/wallet/challenge`

A nonce for the wallet to sign, to prove the caller controls its key.

- **Who may call:** `session`
- **Request body:** object (`application/json`)

| Status | Meaning | Body |
| --- | --- | --- |
| 200 | A nonce for the wallet to sign in the link line. | object (`application/json`) |
| 400 | The request is not valid: `errors` lists each field. | `ProblemDetails` (`application/problem+json`) |
| 401 | Sign-in is required. | `ProblemDetails` (`application/problem+json`) |
| 403 | The caller may not do this. | `ProblemDetails` (`application/problem+json`) |
| 500 | The API failed. Quote `requestId` when reporting it. | `ProblemDetails` (`application/problem+json`) |

#### `GET /v1/organisations`

The organisations that can hold a title: an ID and a name each.

- **Who may call:** `session`
- **Request body:** —

| Parameter | In | Required | Type | Note |
| --- | --- | --- | --- | --- |
| `role` | query | no | string | Only organisations of this kind. |

| Status | Meaning | Body |
| --- | --- | --- |
| 200 | Organisations that can hold a title, by name. | array of object (`application/json`) |
| 400 | The request is not valid: `errors` lists each field. | `ProblemDetails` (`application/problem+json`) |
| 401 | Sign-in is required. | `ProblemDetails` (`application/problem+json`) |
| 403 | The caller may not do this. | `ProblemDetails` (`application/problem+json`) |
| 500 | The API failed. Quote `requestId` when reporting it. | `ProblemDetails` (`application/problem+json`) |

#### `GET /v1/titles`

The titles the caller's organisation issued, holds, or was asked to finance.

- **Who may call:** `session`; or `apiKey`
- **Request body:** —

| Parameter | In | Required | Type | Note |
| --- | --- | --- | --- | --- |
| `holder` | query | no | string | Only the caller's organisation's titles that this key holds: its custody key, or the wallet it linked. |
| `status` | query | no | string |  |
| `cursor` | query | no | string |  |
| `limit` | query | no | integer |  |

| Status | Meaning | Body |
| --- | --- | --- |
| 200 | The caller's organisation's titles, newest first. | object (`application/json`) |
| 400 | The request is not valid: `errors` lists each field. | `ProblemDetails` (`application/problem+json`) |
| 401 | Sign-in is required. | `ProblemDetails` (`application/problem+json`) |
| 403 | The caller may not do this. | `ProblemDetails` (`application/problem+json`) |
| 500 | The API failed. Quote `requestId` when reporting it. | `ProblemDetails` (`application/problem+json`) |

#### `POST /v1/titles`

Issue a title for a bill of lading. Carrier only.

`multipart/form-data` with two parts: `data`, the bill's details as JSON, and `document`, the bill of lading as a PDF of at most 10 MiB. The platform builds the Issue transaction, the carrier's custody key and the fee sponsor sign it, and the worker submits it.

- **Who may call:** `session`
- **Request body:** —

| Status | Meaning | Body |
| --- | --- | --- |
| 202 | The title's transaction was built and signed; the worker submits it. Follow it at /v1/transactions/{transactionId}. | object (`application/json`) |
| 400 | The request is not valid: `errors` lists each field. | `ProblemDetails` (`application/problem+json`) |
| 401 | Sign-in is required. | `ProblemDetails` (`application/problem+json`) |
| 403 | The caller may not do this. | `ProblemDetails` (`application/problem+json`) |
| 409 | The request conflicts with the current state. | `ProblemDetails` (`application/problem+json`) |
| 413 | The request body is too large. | `ProblemDetails` (`application/problem+json`) |
| 415 | The content type is not supported. | `ProblemDetails` (`application/problem+json`) |
| 500 | The API failed. Quote `requestId` when reporting it. | `ProblemDetails` (`application/problem+json`) |
| 503 | A service the API depends on is not available. | `ProblemDetails` (`application/problem+json`) |

#### `GET /v1/titles/{id}`

One title with its on-chain state and history. Parties only.

- **Who may call:** `session`; or `apiKey`
- **Request body:** —

| Parameter | In | Required | Type | Note |
| --- | --- | --- | --- | --- |
| `id` | path | yes | string |  |

| Status | Meaning | Body |
| --- | --- | --- |
| 200 | One title, to one of its parties. | object (`application/json`) |
| 400 | The request is not valid: `errors` lists each field. | `ProblemDetails` (`application/problem+json`) |
| 401 | Sign-in is required. | `ProblemDetails` (`application/problem+json`) |
| 403 | The caller may not do this. | `ProblemDetails` (`application/problem+json`) |
| 404 | Nothing has this address or ID. | `ProblemDetails` (`application/problem+json`) |
| 500 | The API failed. Quote `requestId` when reporting it. | `ProblemDetails` (`application/problem+json`) |

#### `POST /v1/titles/{id}/enforce-transactions`

Build the Enforce for the lender's node to check and sign. The lending bank only.

A listed title answers 409 `cancel-listing-first`. Before the pledge's `enforceable_after` the answer is 409 `not-yet-enforceable`, by the platform's clock and by Cardano's, and no setting changes that. The transaction is valid for ten minutes.

- **Who may call:** `apiKey`
- **Request body:** object (`application/json`)

| Parameter | In | Required | Type | Note |
| --- | --- | --- | --- | --- |
| `id` | path | yes | string |  |

| Status | Meaning | Body |
| --- | --- | --- |
| 201 | A transaction the platform built, as one of its parties sees it. | object (`application/json`) |
| 400 | The request is not valid: `errors` lists each field. | `ProblemDetails` (`application/problem+json`) |
| 401 | Sign-in is required. | `ProblemDetails` (`application/problem+json`) |
| 403 | The caller may not do this. | `ProblemDetails` (`application/problem+json`) |
| 409 | The request conflicts with the current state. | `ProblemDetails` (`application/problem+json`) |
| 422 | The request cannot be processed as sent. | `ProblemDetails` (`application/problem+json`) |
| 500 | The API failed. Quote `requestId` when reporting it. | `ProblemDetails` (`application/problem+json`) |
| 503 | A service the API depends on is not available. | `ProblemDetails` (`application/problem+json`) |

#### `POST /v1/titles/{id}/pledge-transactions`

Build the Pledge transaction for a bank's node to check and sign. Bank nodes only.

Allowed only for an open financing request for this title addressed to the caller's bank. The transaction is valid for ten minutes. The node checks it, signs with the loan's one-time key and sends the witness to POST /v1/transactions/{id}/witnesses. No amount is sent or stored.

- **Who may call:** `apiKey`
- **Request body:** object (`application/json`)

| Parameter | In | Required | Type | Note |
| --- | --- | --- | --- | --- |
| `id` | path | yes | string |  |

| Status | Meaning | Body |
| --- | --- | --- |
| 201 | A transaction the platform built, as one of its parties sees it. | object (`application/json`) |
| 400 | The request is not valid: `errors` lists each field. | `ProblemDetails` (`application/problem+json`) |
| 401 | Sign-in is required. | `ProblemDetails` (`application/problem+json`) |
| 403 | The caller may not do this. | `ProblemDetails` (`application/problem+json`) |
| 422 | The request cannot be processed as sent. | `ProblemDetails` (`application/problem+json`) |
| 500 | The API failed. Quote `requestId` when reporting it. | `ProblemDetails` (`application/problem+json`) |
| 503 | A service the API depends on is not available. | `ProblemDetails` (`application/problem+json`) |

#### `POST /v1/titles/{id}/release-pledge-transactions`

Build the ReleasePledge after an early repayment. The lending bank only.

The title must be pledged on Cardano: a listed one answers 409 `cancel-listing-first`, an active one 409 `not-pledged`. Only the loan's one-time key and the fee sponsor sign; the holder does not. The transaction is valid for ten minutes.

- **Who may call:** `apiKey`
- **Request body:** —

| Parameter | In | Required | Type | Note |
| --- | --- | --- | --- | --- |
| `id` | path | yes | string |  |

| Status | Meaning | Body |
| --- | --- | --- |
| 201 | A transaction the platform built, as one of its parties sees it. | object (`application/json`) |
| 400 | The request is not valid: `errors` lists each field. | `ProblemDetails` (`application/problem+json`) |
| 401 | Sign-in is required. | `ProblemDetails` (`application/problem+json`) |
| 403 | The caller may not do this. | `ProblemDetails` (`application/problem+json`) |
| 409 | The request conflicts with the current state. | `ProblemDetails` (`application/problem+json`) |
| 422 | The request cannot be processed as sent. | `ProblemDetails` (`application/problem+json`) |
| 500 | The API failed. Quote `requestId` when reporting it. | `ProblemDetails` (`application/problem+json`) |
| 503 | A service the API depends on is not available. | `ProblemDetails` (`application/problem+json`) |

#### `POST /v1/titles/{id}/surrender`

Ask the carrier to take a title back (the holder), or approve that (the carrier).

The holder's request builds nothing and signs nothing, so nothing runs out of time while the carrier decides. The carrier's approval builds the Surrender and opens both custody approvals then: the carrier's key signs for the member who approves, the holder's for the member who asked. A holder with its own wallet signs the transaction the answer names. The title must be Active: neither pledged nor listed.

- **Who may call:** `session`
- **Request body:** — (`application/json`)

| Parameter | In | Required | Type | Note |
| --- | --- | --- | --- | --- |
| `id` | path | yes | string |  |

| Status | Meaning | Body |
| --- | --- | --- |
| 201 | The carrier has been asked. Nothing is signed, and nothing has changed on Cardano. | object (`application/json`) |
| 202 | The Surrender was built. Custody has signed for every key it holds. | object (`application/json`) |
| 400 | The request is not valid: `errors` lists each field. | `ProblemDetails` (`application/problem+json`) |
| 401 | Sign-in is required. | `ProblemDetails` (`application/problem+json`) |
| 403 | The caller may not do this. | `ProblemDetails` (`application/problem+json`) |
| 404 | Nothing has this address or ID. | `ProblemDetails` (`application/problem+json`) |
| 409 | The request conflicts with the current state. | `ProblemDetails` (`application/problem+json`) |
| 422 | The request cannot be processed as sent. | `ProblemDetails` (`application/problem+json`) |
| 500 | The API failed. Quote `requestId` when reporting it. | `ProblemDetails` (`application/problem+json`) |
| 503 | A service the API depends on is not available. | `ProblemDetails` (`application/problem+json`) |

#### `POST /v1/titles/{id}/surrender-transaction`

The Surrender for the holder's own wallet, once the carrier has approved.

The fee sponsor pays, so nothing of the wallet is asked for. The answer is the transaction built at the approval while it can still be signed; after that a new one is built on the same approval. A transaction's validity is never extended.

- **Who may call:** `session`
- **Request body:** —

| Parameter | In | Required | Type | Note |
| --- | --- | --- | --- | --- |
| `id` | path | yes | string |  |

| Status | Meaning | Body |
| --- | --- | --- |
| 201 | The Surrender for the holder's wallet. Its witness goes to POST /v1/transactions/{id}/witnesses. | object (`application/json`) |
| 400 | The request is not valid: `errors` lists each field. | `ProblemDetails` (`application/problem+json`) |
| 401 | Sign-in is required. | `ProblemDetails` (`application/problem+json`) |
| 403 | The caller may not do this. | `ProblemDetails` (`application/problem+json`) |
| 404 | Nothing has this address or ID. | `ProblemDetails` (`application/problem+json`) |
| 409 | The request conflicts with the current state. | `ProblemDetails` (`application/problem+json`) |
| 422 | The request cannot be processed as sent. | `ProblemDetails` (`application/problem+json`) |
| 500 | The API failed. Quote `requestId` when reporting it. | `ProblemDetails` (`application/problem+json`) |
| 503 | A service the API depends on is not available. | `ProblemDetails` (`application/problem+json`) |

#### `POST /v1/titles/{id}/transfer`

Endorse a title to a new holder. The holder only; the title must be Active.

- **Who may call:** `session`
- **Request body:** — (`application/json`)

| Parameter | In | Required | Type | Note |
| --- | --- | --- | --- | --- |
| `id` | path | yes | string |  |

| Status | Meaning | Body |
| --- | --- | --- |
| 202 | The transaction was built and signed; the worker submits it. | object (`application/json`) |
| 400 | The request is not valid: `errors` lists each field. | `ProblemDetails` (`application/problem+json`) |
| 401 | Sign-in is required. | `ProblemDetails` (`application/problem+json`) |
| 403 | The caller may not do this. | `ProblemDetails` (`application/problem+json`) |
| 404 | Nothing has this address or ID. | `ProblemDetails` (`application/problem+json`) |
| 422 | The request cannot be processed as sent. | `ProblemDetails` (`application/problem+json`) |
| 500 | The API failed. Quote `requestId` when reporting it. | `ProblemDetails` (`application/problem+json`) |
| 503 | A service the API depends on is not available. | `ProblemDetails` (`application/problem+json`) |

### Transactions

Transactions the platform built: their status and their witnesses.

#### `GET /v1/transactions/{id}`

A transaction's status, its signers by role, and its hash.

- **Who may call:** `session`; or `apiKey`
- **Request body:** —

| Parameter | In | Required | Type | Note |
| --- | --- | --- | --- | --- |
| `id` | path | yes | string (uuid) |  |

| Status | Meaning | Body |
| --- | --- | --- |
| 200 | A transaction the platform built, as one of its parties sees it. | object (`application/json`) |
| 400 | The request is not valid: `errors` lists each field. | `ProblemDetails` (`application/problem+json`) |
| 401 | Sign-in is required. | `ProblemDetails` (`application/problem+json`) |
| 403 | The caller may not do this. | `ProblemDetails` (`application/problem+json`) |
| 404 | Nothing has this address or ID. | `ProblemDetails` (`application/problem+json`) |
| 500 | The API failed. Quote `requestId` when reporting it. | `ProblemDetails` (`application/problem+json`) |

#### `POST /v1/transactions/{id}/witnesses`

Add an outside signer's witness to a transaction the platform built.

- **Who may call:** `session`; or `apiKey`
- **Request body:** — (`application/json`)

| Parameter | In | Required | Type | Note |
| --- | --- | --- | --- | --- |
| `id` | path | yes | string (uuid) |  |

| Status | Meaning | Body |
| --- | --- | --- |
| 200 | A transaction the platform built, as one of its parties sees it. | object (`application/json`) |
| 400 | The request is not valid: `errors` lists each field. | `ProblemDetails` (`application/problem+json`) |
| 401 | Sign-in is required. | `ProblemDetails` (`application/problem+json`) |
| 403 | The caller may not do this. | `ProblemDetails` (`application/problem+json`) |
| 404 | Nothing has this address or ID. | `ProblemDetails` (`application/problem+json`) |
| 409 | The request conflicts with the current state. | `ProblemDetails` (`application/problem+json`) |
| 422 | The request cannot be processed as sent. | `ProblemDetails` (`application/problem+json`) |
| 500 | The API failed. Quote `requestId` when reporting it. | `ProblemDetails` (`application/problem+json`) |
| 503 | A service the API depends on is not available. | `ProblemDetails` (`application/problem+json`) |

### Financing

Financing requests to one chosen member bank, and the member banks' B/L lookup.

#### `GET /v1/bl-lookup`

Member banks: the title issued for a carrier's bill of lading, by exact number.

Answers with the title's ID only. An unknown carrier and an unknown bill get the same 404. At most 30 calls a minute for each key.

- **Who may call:** `apiKey`
- **Request body:** —

| Parameter | In | Required | Type | Note |
| --- | --- | --- | --- | --- |
| `carrierCode` | query | yes | string | The carrier's registry code. Case does not matter. |
| `blNumber` | query | yes | string | The bill of lading number, as printed. Spaces, hyphens and case do not matter. |

| Status | Meaning | Body |
| --- | --- | --- |
| 200 | The titles issued for this bill: usually one. More than one means two titles exist for one bill. | object (`application/json`) |
| 400 | The request is not valid: `errors` lists each field. | `ProblemDetails` (`application/problem+json`) |
| 401 | Sign-in is required. | `ProblemDetails` (`application/problem+json`) |
| 403 | The caller may not do this. | `ProblemDetails` (`application/problem+json`) |
| 404 | Nothing has this address or ID. | `ProblemDetails` (`application/problem+json`) |
| 429 | Too many requests. `retry-after` says when to try again. | `ProblemDetails` (`application/problem+json`) |
| 500 | The API failed. Quote `requestId` when reporting it. | `ProblemDetails` (`application/problem+json`) |

#### `GET /v1/financing-requests`

The caller's financing requests, newest first.

An exporter sees the requests it made, each with the bank's name and the bill number. A bank sees the requests addressed to it, and not the bill number: that is on GET /v1/financing-requests/{id}, which is audited. No salt, no report and no amount.

- **Who may call:** `session`; or `apiKey`
- **Request body:** —

| Status | Meaning | Body |
| --- | --- | --- |
| 200 | The caller's financing requests, newest first, at most 100. No salt and no amount. | object (`application/json`) |
| 401 | Sign-in is required. | `ProblemDetails` (`application/problem+json`) |
| 403 | The caller may not do this. | `ProblemDetails` (`application/problem+json`) |
| 500 | The API failed. Quote `requestId` when reporting it. | `ProblemDetails` (`application/problem+json`) |

#### `POST /v1/financing-requests`

Ask one member bank for finance, against a title or against an invoice.

No amount, tenor or rate: those are agreed with the bank and exist only in its node. With `consent: true` the exporter agrees that this bank, and no other, is sent the bill number and, for a title, its salt and the signed AI report.

- **Who may call:** `session`
- **Request body:** — (`application/json`)

| Status | Meaning | Body |
| --- | --- | --- |
| 201 | The request is open, and the bank has been told. Read it with GET /v1/financing-requests/{id}. | object (`application/json`) |
| 400 | The request is not valid: `errors` lists each field. | `ProblemDetails` (`application/problem+json`) |
| 401 | Sign-in is required. | `ProblemDetails` (`application/problem+json`) |
| 403 | The caller may not do this. | `ProblemDetails` (`application/problem+json`) |
| 404 | Nothing has this address or ID. | `ProblemDetails` (`application/problem+json`) |
| 409 | The request conflicts with the current state. | `ProblemDetails` (`application/problem+json`) |
| 500 | The API failed. Quote `requestId` when reporting it. | `ProblemDetails` (`application/problem+json`) |

#### `GET /v1/financing-requests/{id}`

A financing request: its status, and for the bank it is addressed to, what was shared.

For the exporter that made the request and the bank it is addressed to. For anyone else the request does not exist. Every read by the bank is recorded in the audit log.

- **Who may call:** `session`; or `apiKey`
- **Request body:** —

| Parameter | In | Required | Type | Note |
| --- | --- | --- | --- | --- |
| `id` | path | yes | string (uuid) |  |

| Status | Meaning | Body |
| --- | --- | --- |
| 200 | A financing request, as its exporter or the bank it is addressed to may see it. Anyone else gets 404. | object (`application/json`) |
| 400 | The request is not valid: `errors` lists each field. | `ProblemDetails` (`application/problem+json`) |
| 401 | Sign-in is required. | `ProblemDetails` (`application/problem+json`) |
| 403 | The caller may not do this. | `ProblemDetails` (`application/problem+json`) |
| 404 | Nothing has this address or ID. | `ProblemDetails` (`application/problem+json`) |
| 500 | The API failed. Quote `requestId` when reporting it. | `ProblemDetails` (`application/problem+json`) |

#### `POST /v1/financing-requests/{id}/decline`

The bank a request is addressed to declines it, with a reason code and no words.

- **Who may call:** `apiKey`
- **Request body:** object (`application/json`)

| Parameter | In | Required | Type | Note |
| --- | --- | --- | --- | --- |
| `id` | path | yes | string (uuid) |  |

| Status | Meaning | Body |
| --- | --- | --- |
| 200 | The request is declined. | object (`application/json`) |
| 400 | The request is not valid: `errors` lists each field. | `ProblemDetails` (`application/problem+json`) |
| 401 | Sign-in is required. | `ProblemDetails` (`application/problem+json`) |
| 403 | The caller may not do this. | `ProblemDetails` (`application/problem+json`) |
| 404 | Nothing has this address or ID. | `ProblemDetails` (`application/problem+json`) |
| 409 | The request conflicts with the current state. | `ProblemDetails` (`application/problem+json`) |
| 500 | The API failed. Quote `requestId` when reporting it. | `ProblemDetails` (`application/problem+json`) |

### Listings

Offering a title for sale, the lender's approval, and buying it.

#### `GET /v1/listings`

The caller's listings: its own (`seller=me`), the offers to its key (`buyer=`), or, to a bank's node, the proposals that wait for its approval.

- **Who may call:** `session`; or `apiKey`
- **Request body:** —

| Parameter | In | Required | Type | Note |
| --- | --- | --- | --- | --- |
| `seller` | query | no | string | The caller's own listings. |
| `titleId` | query | no | string |  |
| `buyer` | query | no | string | The offers to a key of the caller's organisation. |

| Status | Meaning | Body |
| --- | --- | --- |
| 200 | To a portal: `items`. To a bank's node: `listings`, as its client reads them. | — (`application/json`) |
| 400 | The request is not valid: `errors` lists each field. | `ProblemDetails` (`application/problem+json`) |
| 401 | Sign-in is required. | `ProblemDetails` (`application/problem+json`) |
| 403 | The caller may not do this. | `ProblemDetails` (`application/problem+json`) |
| 500 | The API failed. Quote `requestId` when reporting it. | `ProblemDetails` (`application/problem+json`) |

#### `GET /v1/listings/{id}`

One listing, to its seller, its buyer, the lender's node or the buyer's bank's node.

- **Who may call:** `session`; or `apiKey`
- **Request body:** —

| Parameter | In | Required | Type | Note |
| --- | --- | --- | --- | --- |
| `id` | path | yes | string (uuid) |  |

| Status | Meaning | Body |
| --- | --- | --- |
| 200 | The listing, as a party to it may see it. The lender is never named. | object (`application/json`) |
| 400 | The request is not valid: `errors` lists each field. | `ProblemDetails` (`application/problem+json`) |
| 401 | Sign-in is required. | `ProblemDetails` (`application/problem+json`) |
| 403 | The caller may not do this. | `ProblemDetails` (`application/problem+json`) |
| 404 | Nothing has this address or ID. | `ProblemDetails` (`application/problem+json`) |
| 500 | The API failed. Quote `requestId` when reporting it. | `ProblemDetails` (`application/problem+json`) |

#### `POST /v1/listings/{id}/approve`

Approve the sale of a title pledged to the caller's bank. The lender's node only.

Atomic swap: the lender's share of the price. Bank-confirmed: the hash of the terms, and nothing else. The platform then builds the List; the lender's one-time key signs it through POST /v1/transactions/{id}/witnesses.

- **Who may call:** `apiKey`
- **Request body:** — (`application/json`)

| Parameter | In | Required | Type | Note |
| --- | --- | --- | --- | --- |
| `id` | path | yes | string (uuid) |  |

| Status | Meaning | Body |
| --- | --- | --- |
| 201 | A transaction the platform built, as one of its parties sees it. | object (`application/json`) |
| 400 | The request is not valid: `errors` lists each field. | `ProblemDetails` (`application/problem+json`) |
| 401 | Sign-in is required. | `ProblemDetails` (`application/problem+json`) |
| 403 | The caller may not do this. | `ProblemDetails` (`application/problem+json`) |
| 404 | Nothing has this address or ID. | `ProblemDetails` (`application/problem+json`) |
| 409 | The request conflicts with the current state. | `ProblemDetails` (`application/problem+json`) |
| 422 | The request cannot be processed as sent. | `ProblemDetails` (`application/problem+json`) |
| 500 | The API failed. Quote `requestId` when reporting it. | `ProblemDetails` (`application/problem+json`) |
| 503 | A service the API depends on is not available. | `ProblemDetails` (`application/problem+json`) |

#### `POST /v1/listings/{id}/buy-transaction`

Build the Buy for the buyer's own wallet. The buyer only; atomic swap only.

The wallet pays the price, the fee and the collateral: the fee sponsor has no part in it. The platform reads the wallet's outputs from Cardano; the addresses sent only say where to look. `unsignedTx` is exactly what was stored: the wallet's witness is accepted only over those bytes.

- **Who may call:** `session`
- **Request body:** object (`application/json`)

| Parameter | In | Required | Type | Note |
| --- | --- | --- | --- | --- |
| `id` | path | yes | string (uuid) |  |

| Status | Meaning | Body |
| --- | --- | --- |
| 201 | The Buy for the wallet to check and sign. Its witness goes to POST /v1/transactions/{id}/witnesses. | object (`application/json`) |
| 400 | The request is not valid: `errors` lists each field. | `ProblemDetails` (`application/problem+json`) |
| 401 | Sign-in is required. | `ProblemDetails` (`application/problem+json`) |
| 403 | The caller may not do this. | `ProblemDetails` (`application/problem+json`) |
| 404 | Nothing has this address or ID. | `ProblemDetails` (`application/problem+json`) |
| 422 | The request cannot be processed as sent. | `ProblemDetails` (`application/problem+json`) |
| 500 | The API failed. Quote `requestId` when reporting it. | `ProblemDetails` (`application/problem+json`) |
| 503 | A service the API depends on is not available. | `ProblemDetails` (`application/problem+json`) |

#### `POST /v1/listings/{id}/cancel`

Cancel a listing: its holder, its lender's node, or anyone once it has expired.

A proposal that never reached Cardano is closed without a transaction, by its seller. Otherwise a CancelListing is built: the holder's custody key signs for its member, a holder's own wallet or the lender's node signs through POST /v1/transactions/{id}/witnesses, and after the listing's end only the fee sponsor signs. Anyone else is refused.

- **Who may call:** `session`; or `apiKey`
- **Request body:** —

| Parameter | In | Required | Type | Note |
| --- | --- | --- | --- | --- |
| `id` | path | yes | string (uuid) |  |

| Status | Meaning | Body |
| --- | --- | --- |
| 200 | The proposal was never on Cardano: it is closed, and there is no transaction. | object (`application/json`) |
| 201 | The CancelListing. `transactionId` repeats `id`, under the name the portals read. | object (`application/json`) |
| 400 | The request is not valid: `errors` lists each field. | `ProblemDetails` (`application/problem+json`) |
| 401 | Sign-in is required. | `ProblemDetails` (`application/problem+json`) |
| 403 | The caller may not do this. | `ProblemDetails` (`application/problem+json`) |
| 404 | Nothing has this address or ID. | `ProblemDetails` (`application/problem+json`) |
| 409 | The request conflicts with the current state. | `ProblemDetails` (`application/problem+json`) |
| 422 | The request cannot be processed as sent. | `ProblemDetails` (`application/problem+json`) |
| 500 | The API failed. Quote `requestId` when reporting it. | `ProblemDetails` (`application/problem+json`) |
| 503 | A service the API depends on is not available. | `ProblemDetails` (`application/problem+json`) |

#### `POST /v1/listings/{id}/confirm-funds`

Say that the money of a bank-confirmed sale has arrived. The seller only.

This is the approval the platform's custody signs the release against: without it the holder's key does not sign, whoever asks. It builds no transaction. If the buyer's bank has already asked for the release, custody signs that one now.

- **Who may call:** `session`
- **Request body:** object (`application/json`)

| Parameter | In | Required | Type | Note |
| --- | --- | --- | --- | --- |
| `id` | path | yes | string (uuid) |  |

| Status | Meaning | Body |
| --- | --- | --- |
| 200 | When the seller said the money had arrived. | object (`application/json`) |
| 400 | The request is not valid: `errors` lists each field. | `ProblemDetails` (`application/problem+json`) |
| 401 | Sign-in is required. | `ProblemDetails` (`application/problem+json`) |
| 403 | The caller may not do this. | `ProblemDetails` (`application/problem+json`) |
| 404 | Nothing has this address or ID. | `ProblemDetails` (`application/problem+json`) |
| 409 | The request conflicts with the current state. | `ProblemDetails` (`application/problem+json`) |
| 422 | The request cannot be processed as sent. | `ProblemDetails` (`application/problem+json`) |
| 500 | The API failed. Quote `requestId` when reporting it. | `ProblemDetails` (`application/problem+json`) |
| 503 | A service the API depends on is not available. | `ProblemDetails` (`application/problem+json`) |

#### `GET /v1/listings/{id}/release-transaction`

The release under way for a listing, to the two banks that sign it.

- **Who may call:** `apiKey`
- **Request body:** —

| Parameter | In | Required | Type | Note |
| --- | --- | --- | --- | --- |
| `id` | path | yes | string (uuid) |  |

| Status | Meaning | Body |
| --- | --- | --- |
| 200 | A transaction the platform built, as one of its parties sees it. | object (`application/json`) |
| 400 | The request is not valid: `errors` lists each field. | `ProblemDetails` (`application/problem+json`) |
| 401 | Sign-in is required. | `ProblemDetails` (`application/problem+json`) |
| 403 | The caller may not do this. | `ProblemDetails` (`application/problem+json`) |
| 404 | Nothing has this address or ID. | `ProblemDetails` (`application/problem+json`) |
| 500 | The API failed. Quote `requestId` when reporting it. | `ProblemDetails` (`application/problem+json`) |
| 503 | A service the API depends on is not available. | `ProblemDetails` (`application/problem+json`) |

#### `POST /v1/listings/{id}/release-transaction`

Build the release of a bank-confirmed sale. The buyer's bank's node only.

`paymentRef` is the blake2b-256 hash of the bank's payment reference; the reference itself never reaches the platform. Three keys sign: the buyer's bank's, from its node; the holder's, in custody, only once its member has confirmed the funds; and for a pledged title the lender's one-time key, from its node, which is told by `release.signature_requested`. The transaction is valid for `RELEASE_WINDOW_MINUTES` (120 at most) and never past the listing's end; when it lapses the node asks for a new one.

- **Who may call:** `apiKey`
- **Request body:** object (`application/json`)

| Parameter | In | Required | Type | Note |
| --- | --- | --- | --- | --- |
| `id` | path | yes | string (uuid) |  |

| Status | Meaning | Body |
| --- | --- | --- |
| 201 | A transaction the platform built, as one of its parties sees it. | object (`application/json`) |
| 400 | The request is not valid: `errors` lists each field. | `ProblemDetails` (`application/problem+json`) |
| 401 | Sign-in is required. | `ProblemDetails` (`application/problem+json`) |
| 403 | The caller may not do this. | `ProblemDetails` (`application/problem+json`) |
| 404 | Nothing has this address or ID. | `ProblemDetails` (`application/problem+json`) |
| 409 | The request conflicts with the current state. | `ProblemDetails` (`application/problem+json`) |
| 422 | The request cannot be processed as sent. | `ProblemDetails` (`application/problem+json`) |
| 500 | The API failed. Quote `requestId` when reporting it. | `ProblemDetails` (`application/problem+json`) |
| 503 | A service the API depends on is not available. | `ProblemDetails` (`application/problem+json`) |

#### `POST /v1/titles/{id}/listings`

Offer a title for sale to one buyer. The holder only.

An unpledged title is listed at once. A pledged title is only proposed: its lender's node is asked to approve, and nothing is built until it does.

- **Who may call:** `session`
- **Request body:** — (`application/json`)

| Parameter | In | Required | Type | Note |
| --- | --- | --- | --- | --- |
| `id` | path | yes | string |  |

| Status | Meaning | Body |
| --- | --- | --- |
| 201 | The listing. A pledged title has no transaction until its lender approves. | object (`application/json`) |
| 400 | The request is not valid: `errors` lists each field. | `ProblemDetails` (`application/problem+json`) |
| 401 | Sign-in is required. | `ProblemDetails` (`application/problem+json`) |
| 403 | The caller may not do this. | `ProblemDetails` (`application/problem+json`) |
| 404 | Nothing has this address or ID. | `ProblemDetails` (`application/problem+json`) |
| 422 | The request cannot be processed as sent. | `ProblemDetails` (`application/problem+json`) |
| 500 | The API failed. Quote `requestId` when reporting it. | `ProblemDetails` (`application/problem+json`) |
| 503 | A service the API depends on is not available. | `ProblemDetails` (`application/problem+json`) |

### Admin

The consortium admin: members, health and the audit log.

#### `GET /v1/admin/audit-log`

The audit log, newest first. The stored details are not returned.

- **Who may call:** `session`
- **Request body:** —

| Parameter | In | Required | Type | Note |
| --- | --- | --- | --- | --- |
| `actor` | query | no | string |  |
| `organisation` | query | no | string |  |
| `action` | query | no | string |  |
| `from` | query | no | string (date-time) |  |
| `to` | query | no | string (date-time) |  |
| `cursor` | query | no | string |  |

| Status | Meaning | Body |
| --- | --- | --- |
| 200 | Audit entries, newest first. `details` is never included. | object (`application/json`) |
| 400 | The request is not valid: `errors` lists each field. | `ProblemDetails` (`application/problem+json`) |
| 401 | Sign-in is required. | `ProblemDetails` (`application/problem+json`) |
| 403 | The caller may not do this. | `ProblemDetails` (`application/problem+json`) |
| 500 | The API failed. Quote `requestId` when reporting it. | `ProblemDetails` (`application/problem+json`) |

#### `GET /v1/admin/health`

Whether the database, Koios, the proof server and the Midnight indexer answered.

- **Who may call:** `session`
- **Request body:** —

| Status | Meaning | Body |
| --- | --- | --- |
| 200 | Whether the API's dependencies answered. No URL and no secret. | object (`application/json`) |
| 401 | Sign-in is required. | `ProblemDetails` (`application/problem+json`) |
| 403 | The caller may not do this. | `ProblemDetails` (`application/problem+json`) |
| 500 | The API failed. Quote `requestId` when reporting it. | `ProblemDetails` (`application/problem+json`) |

#### `GET /v1/admin/members`

Banks recorded in the registry, and the carriers' member keys.

A bank is named when its registry key hash is stored. A carrier is named from its custody member key. Admin keys are not held here.

- **Who may call:** `session`
- **Request body:** —

| Status | Meaning | Body |
| --- | --- | --- |
| 200 | Who the platform says holds a registry key. Cardano holds the key, never the name. | object (`application/json`) |
| 401 | Sign-in is required. | `ProblemDetails` (`application/problem+json`) |
| 403 | The caller may not do this. | `ProblemDetails` (`application/problem+json`) |
| 500 | The API failed. Quote `requestId` when reporting it. | `ProblemDetails` (`application/problem+json`) |

#### `GET /v1/admin/midnight-members`

The financing registry's member leaves.

The leaves are on Midnight. This API does not read them: inventing an empty list would say that no bank had been added. The consortium's own scripts read the contract.

- **Who may call:** `session`
- **Request body:** —

| Status | Meaning | Body |
| --- | --- | --- |
| 200 | Not returned. This route answers 503. | object (`application/json`) |
| 401 | Sign-in is required. | `ProblemDetails` (`application/problem+json`) |
| 403 | The caller may not do this. | `ProblemDetails` (`application/problem+json`) |
| 500 | The API failed. Quote `requestId` when reporting it. | `ProblemDetails` (`application/problem+json`) |
| 503 | A service the API depends on is not available. | `ProblemDetails` (`application/problem+json`) |

<!-- END GENERATED: platform -->

## 4. Bank node API

Each bank runs its own bank node. The node serves this API **from its own origin**, and only that bank's console uses it. The platform's web app never calls it, and the console never calls the platform: loan amounts, clients and terms stay inside the bank (DESIGN [§9](DESIGN.md#9-bank-node), threat T24 in [§12.1](DESIGN.md#121-threats-and-mitigations)).

<!-- BEGIN GENERATED: bank-node -->

From `docs/openapi/bank-node.json`: ClearShade bank node API 0.1.0, OpenAPI 3.1.0. 35 operations.

### Financing

Financing requests, due diligence, the decision and the saga.

#### `GET /api/inbox`

- **Who may call:** Not stated in the OpenAPI document
- **Request body:** —

| Parameter | In | Required | Type | Note |
| --- | --- | --- | --- | --- |
| `status` | query | no | string |  |

| Status | Meaning | Body |
| --- | --- | --- |
| 200 | Default Response | object (`application/json`) |

#### `POST /api/inbox/{id}/approve`

- **Who may call:** Not stated in the OpenAPI document
- **Request body:** object (`application/json`)

| Parameter | In | Required | Type | Note |
| --- | --- | --- | --- | --- |
| `id` | path | yes | string (uuid) |  |

| Status | Meaning | Body |
| --- | --- | --- |
| 200 | Default Response | object (`application/json`) |

#### `POST /api/inbox/{id}/decline`

- **Who may call:** Not stated in the OpenAPI document
- **Request body:** object (`application/json`)

| Parameter | In | Required | Type | Note |
| --- | --- | --- | --- | --- |
| `id` | path | yes | string (uuid) |  |

| Status | Meaning | Body |
| --- | --- | --- |
| 200 | Default Response | — |

#### `GET /api/inbox/{id}/due-diligence`

- **Who may call:** Not stated in the OpenAPI document
- **Request body:** —

| Parameter | In | Required | Type | Note |
| --- | --- | --- | --- | --- |
| `id` | path | yes | string (uuid) |  |

| Status | Meaning | Body |
| --- | --- | --- |
| 200 | Default Response | object (`application/json`) |

#### `GET /api/sagas/{id}`

- **Who may call:** Not stated in the OpenAPI document
- **Request body:** —

| Parameter | In | Required | Type | Note |
| --- | --- | --- | --- | --- |
| `id` | path | yes | string (uuid) |  |

| Status | Meaning | Body |
| --- | --- | --- |
| 200 | Default Response | object (`application/json`) |

#### `GET /api/sagas/{id}/stream`

- **Who may call:** Not stated in the OpenAPI document
- **Request body:** —

| Parameter | In | Required | Type | Note |
| --- | --- | --- | --- | --- |
| `id` | path | yes | string (uuid) |  |

| Status | Meaning | Body |
| --- | --- | --- |
| 200 | Default Response | — |

### Loans

The portfolio, one loan, enforcement.

#### `GET /api/loans/{id}`

- **Who may call:** Not stated in the OpenAPI document
- **Request body:** —

| Parameter | In | Required | Type | Note |
| --- | --- | --- | --- | --- |
| `id` | path | yes | string (uuid) |  |

| Status | Meaning | Body |
| --- | --- | --- |
| 200 | Default Response | object (`application/json`) |

#### `POST /api/loans/{id}/enforce`

- **Who may call:** Not stated in the OpenAPI document
- **Request body:** —

| Parameter | In | Required | Type | Note |
| --- | --- | --- | --- | --- |
| `id` | path | yes | string (uuid) |  |

| Status | Meaning | Body |
| --- | --- | --- |
| 200 | Default Response | object (`application/json`) |

#### `POST /api/loans/{id}/release-pledge`

- **Who may call:** Not stated in the OpenAPI document
- **Request body:** —

| Parameter | In | Required | Type | Note |
| --- | --- | --- | --- | --- |
| `id` | path | yes | string (uuid) |  |

| Status | Meaning | Body |
| --- | --- | --- |
| 200 | Default Response | object (`application/json`) |

#### `GET /api/portfolio`

- **Who may call:** Not stated in the OpenAPI document
- **Request body:** —

| Status | Meaning | Body |
| --- | --- | --- |
| 200 | Default Response | object (`application/json`) |

### Claims

Claims in the financing registry, and the check of one shipment.

#### `GET /api/claims`

- **Who may call:** Not stated in the OpenAPI document
- **Request body:** —

| Status | Meaning | Body |
| --- | --- | --- |
| 200 | Default Response | object (`application/json`) |

#### `POST /api/claims/{id}/release`

- **Who may call:** Not stated in the OpenAPI document
- **Request body:** —

| Parameter | In | Required | Type | Note |
| --- | --- | --- | --- | --- |
| `id` | path | yes | string (uuid) |  |

| Status | Meaning | Body |
| --- | --- | --- |
| 200 | Default Response | object (`application/json`) |

#### `POST /api/claims/{id}/renew`

- **Who may call:** Not stated in the OpenAPI document
- **Request body:** object (`application/json`)

| Parameter | In | Required | Type | Note |
| --- | --- | --- | --- | --- |
| `id` | path | yes | string (uuid) |  |

| Status | Meaning | Body |
| --- | --- | --- |
| 200 | Default Response | object (`application/json`) |

#### `POST /api/shipments/check`

- **Who may call:** Not stated in the OpenAPI document
- **Request body:** object (`application/json`)

| Status | Meaning | Body |
| --- | --- | --- |
| 200 | Default Response | object (`application/json`) |

### Sales

Listings and bank-confirmed (Mode A) sales.

#### `GET /api/listings/pending`

- **Who may call:** Not stated in the OpenAPI document
- **Request body:** —

| Status | Meaning | Body |
| --- | --- | --- |
| 200 | Default Response | object (`application/json`) |

#### `POST /api/listings/{id}/approve`

- **Who may call:** Not stated in the OpenAPI document
- **Request body:** — (`application/json`)

| Parameter | In | Required | Type | Note |
| --- | --- | --- | --- | --- |
| `id` | path | yes | string (uuid) |  |

| Status | Meaning | Body |
| --- | --- | --- |
| 200 | Default Response | object (`application/json`) |

#### `POST /api/listings/{id}/cancel`

- **Who may call:** Not stated in the OpenAPI document
- **Request body:** —

| Parameter | In | Required | Type | Note |
| --- | --- | --- | --- | --- |
| `id` | path | yes | string (uuid) |  |

| Status | Meaning | Body |
| --- | --- | --- |
| 200 | Default Response | object (`application/json`) |

#### `GET /api/mode-a`

- **Who may call:** Not stated in the OpenAPI document
- **Request body:** —

| Status | Meaning | Body |
| --- | --- | --- |
| 200 | Default Response | object (`application/json`) |

#### `POST /api/mode-a/{id}/confirm-payment`

- **Who may call:** Not stated in the OpenAPI document
- **Request body:** object (`application/json`)

| Parameter | In | Required | Type | Note |
| --- | --- | --- | --- | --- |
| `id` | path | yes | string (uuid) |  |

| Status | Meaning | Body |
| --- | --- | --- |
| 200 | Default Response | object (`application/json`) |

#### `POST /api/mode-a/{id}/sign-release`

- **Who may call:** Not stated in the OpenAPI document
- **Request body:** object (`application/json`)

| Parameter | In | Required | Type | Note |
| --- | --- | --- | --- | --- |
| `id` | path | yes | string (uuid) |  |

| Status | Meaning | Body |
| --- | --- | --- |
| 200 | Default Response | object (`application/json`) |

### Reconciliation

Alerts of the reconciliation job, and a run on demand.

#### `GET /api/alerts`

- **Who may call:** Not stated in the OpenAPI document
- **Request body:** —

| Status | Meaning | Body |
| --- | --- | --- |
| 200 | Default Response | object (`application/json`) |

#### `POST /api/alerts/{id}/ack`

- **Who may call:** Not stated in the OpenAPI document
- **Request body:** —

| Parameter | In | Required | Type | Note |
| --- | --- | --- | --- | --- |
| `id` | path | yes | string (uuid) |  |

| Status | Meaning | Body |
| --- | --- | --- |
| 200 | Default Response | — |

#### `POST /api/reconcile`

- **Who may call:** Not stated in the OpenAPI document
- **Request body:** —

| Status | Meaning | Body |
| --- | --- | --- |
| 200 | Default Response | object (`application/json`) |

### Peers

Messages from another bank's node, authenticated by an HMAC.

#### `POST /api/peer/mode-a-terms`

- **Who may call:** Not stated in the OpenAPI document
- **Request body:** object (`application/json`)

| Status | Meaning | Body |
| --- | --- | --- |
| 200 | Default Response | — |

### Loan booking

For the bank's own loan system, with its own API key.

#### `POST /api/booking/loans`

- **Who may call:** Not stated in the OpenAPI document
- **Request body:** object (`application/json`)

| Status | Meaning | Body |
| --- | --- | --- |
| 200 | Default Response | object (`application/json`) |
| 201 | Default Response | object (`application/json`) |

#### `GET /api/booking/loans/{reference}`

- **Who may call:** Not stated in the OpenAPI document
- **Request body:** —

| Parameter | In | Required | Type | Note |
| --- | --- | --- | --- | --- |
| `reference` | path | yes | string |  |

| Status | Meaning | Body |
| --- | --- | --- |
| 200 | Default Response | object (`application/json`) |

#### `POST /api/booking/loans/{reference}/close`

- **Who may call:** Not stated in the OpenAPI document
- **Request body:** —

| Parameter | In | Required | Type | Note |
| --- | --- | --- | --- | --- |
| `reference` | path | yes | string |  |

| Status | Meaning | Body |
| --- | --- | --- |
| 200 | Default Response | object (`application/json`) |

#### `POST /api/booking/shipments/check`

- **Who may call:** Not stated in the OpenAPI document
- **Request body:** object (`application/json`)

| Status | Meaning | Body |
| --- | --- | --- |
| 200 | Default Response | object (`application/json`) |

### Demo

Only in demo mode.

#### `POST /api/demo/tusd-mint`

- **Who may call:** Not stated in the OpenAPI document
- **Request body:** object (`application/json`)

| Status | Meaning | Body |
| --- | --- | --- |
| 200 | Default Response | object (`application/json`) |

### Other

#### `POST /api/auth/sign-in`

- **Who may call:** Not stated in the OpenAPI document
- **Request body:** object (`application/json`)

| Status | Meaning | Body |
| --- | --- | --- |
| 200 | Default Response | — |

#### `POST /api/auth/sign-out`

- **Who may call:** Not stated in the OpenAPI document
- **Request body:** —

| Status | Meaning | Body |
| --- | --- | --- |
| 200 | Default Response | — |

#### `GET /api/config`

- **Who may call:** Not stated in the OpenAPI document
- **Request body:** —

| Status | Meaning | Body |
| --- | --- | --- |
| 200 | Default Response | — |

#### `GET /api/me`

- **Who may call:** Not stated in the OpenAPI document
- **Request body:** —

| Status | Meaning | Body |
| --- | --- | --- |
| 200 | Default Response | — |

#### `GET /healthz`

- **Who may call:** Not stated in the OpenAPI document
- **Request body:** —

| Status | Meaning | Body |
| --- | --- | --- |
| 200 | Default Response | — |

#### `GET /readyz`

- **Who may call:** Not stated in the OpenAPI document
- **Request body:** —

| Status | Meaning | Body |
| --- | --- | --- |
| 200 | Default Response | — |

<!-- END GENERATED: bank-node -->
