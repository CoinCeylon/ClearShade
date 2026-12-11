# API reference

The HTTP interfaces of ClearShade: the platform API, and the API each bank node serves to its own console.

The design is in [DESIGN.md](DESIGN.md) ([§8 Platform API and services](DESIGN.md#8-platform-api-and-services), [§9 Bank node](DESIGN.md#9-bank-node)). This document is the reference. Its two endpoint lists are generated from the OpenAPI documents that the services publish, by `pnpm docs:gen`. Do not edit the text between a `BEGIN GENERATED` and an `END GENERATED` comment by hand.

## State of the build

**Neither service publishes an OpenAPI document yet**, so the two generated lists below say "Not exported yet". What the web app and the bank console run against today is a stand-in inside each app, not these services.

Until the lists are generated, the planned endpoints are the tables in DESIGN [§8.2 Resources](DESIGN.md#82-resources). They are a plan, not a record of what is built.

To fill the lists, a service exports its OpenAPI document to `docs/openapi/platform.json` or `docs/openapi/bank-node.json`, and `pnpm docs:gen` renders it here. CI fails when this file is out of date with those documents.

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
| Events | A cursor-based event feed, `GET /v1/events`, that bank nodes and simulators poll: title issued, pledged, listed, sold, surrendered; check completed; financing request received. Signed webhooks are a stretch goal and are not built |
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

Not exported yet: `docs/openapi/platform.json` does not exist. When it does, `pnpm docs:gen` renders it here.

<!-- END GENERATED: platform -->

## 4. Bank node API

Each bank runs its own bank node. The node serves this API **from its own origin**, and only that bank's console uses it. The platform's web app never calls it, and the console never calls the platform: loan amounts, clients and terms stay inside the bank (DESIGN [§9](DESIGN.md#9-bank-node), threat T24 in [§12.1](DESIGN.md#121-threats-and-mitigations)).

<!-- BEGIN GENERATED: bank-node -->

Not exported yet: `docs/openapi/bank-node.json` does not exist. When it does, `pnpm docs:gen` renders it here.

<!-- END GENERATED: bank-node -->
