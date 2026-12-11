# Security review

Checked against [DESIGN.md §12](DESIGN.md#12-security-and-threat-model) on 11 December 2026. Each row names the code or the test that holds the mitigation. A row that is a stated limit of the demo says so, in the same words as the design.

This is a reading of the code and its tests. It is not a penetration test, and it did not move funds on a public network.

| # | How it was checked | Result |
| --- | --- | --- |
| T1 | `title` mint tests require the token to be paid to the script's enterprise address (`contracts/cardano`, issue #20). | Held by the validator. |
| T2 | Spend tests for Transfer, Pledge, ReleasePledge and Enforce check that a redeemer cannot clear fields it does not own (issue #21). | Held by the validator. |
| T3 | List and CancelListing tests keep the pledge on a listed title and restore it when the listing is cancelled (issue #22). | Held by the validator. |
| T4 | The registry is identified by its one-shot auth NFT. The loophole suite covers a forged registry (issue #23). | Held by the validator. |
| T5 | Buy tests require one title input and tag each payment with that title (issue #22). | Held by the validator. |
| T6 | The continuing output must be the same address and hold only the title and ADA. Covered by the loophole suite (issue #23). | Held by the validator. |
| T7 | The bank node checks the bill number against `bl_commitment` before it computes a shipment key. `GET /v1/bl-lookup` normalises the number. A claim with no title still depends on the bank's own check of the paper, as DESIGN §7.4 states. | Held where a title exists. The no-title case is the stated limit. |
| T8 | A second `registerClaim` on the same shipment key is refused. The Preview smoke in `deployments/midnight-preview.json` recorded that refusal. Two bills for one cargo (house and master) still make two keys. | Held for one bill number. The two-bill case is the stated limit. |
| T9 | Claims expire, and none can outlive the registry's lifetime cap. `renewClaim` is in the Compact tests. The auditor script is `pnpm audit:claim`. | Held in the contract. A live `audit:claim` on Preview was not part of the recorded smoke. |
| T10 | Pledges use a one-time key (`apps/bank-node` key manager). The platform fee sponsor pays the Cardano fee (`apps/api/src/sponsor`). The pledge stores a claim commitment, not the Midnight key. The operator still sees which bank an exporter asked, because the platform relays the request. | Held for the public chain. The operator limit is stated in the README. |
| T11 | The pepper is a file under `.keys/`, read by the bank node, and is not a public input of a circuit. Rotation is still the roadmap item in DESIGN §13. | Held for this build. Rotation is not built. |
| T12 | `apps/bank-node/src/policy/signing-policy.ts` refuses a transaction that does not match the loan. The policy tests sign with the real builders and reject a wider validity window. | Held. |
| T13 | `ConfirmRelease` requires the holder's signature as well as the banks'. The Mode A tests cover a release the exporter did not sign (issue #22). | Held by the validator. |
| T14 | Extraction is grounded against the document text. The rules, not the model, set the outcome. The injection fixtures in `apps/worker` are refused, and hidden text is reported beside the signed report, not inside it (issue #60). White text printed over a visible line can still count as visible. | Held for the fixtures. That one gap is stated. |
| T15 | Custody keys are sealed (AES-256-GCM) and a pledge intent is bound to one open financing request (`apps/api/src/custody`). Production would use a KMS. The demo holds the keys on the platform, as the README says. | Held for the demo's stated custody. |
| T16 | Roles and scopes are one matrix (`apps/api/src/auth/rbac.ts`), checked against DESIGN §8.3 by `apps/api/test/auth/rbac.test.ts`. Transaction posts require an idempotency key. Sign-in and uploads are rate limited. | Held. |
| T17 | `GET /v1/events` returns only the caller's organisation. The tests check that another bank's feed does not contain the first bank's bill number or salt. A webhook is signed with HMAC-SHA256 over the exact body and a timestamp, and a receiver rejects a replay older than five minutes (`packages/shared/src/webhooks.ts`, `apps/api/src/webhooks/`). The secret is sealed and returned once. Registration refuses a private or link-local address. | Held. |
| T18 | `.env` and `.keys/` are gitignored. CI runs the secret scan. A commit is refused without gitleaks. | Held. |
| T19 | The session cookie is httpOnly and SameSite. State-changing requests need the CSRF token from the session. The web app sends a Content-Security-Policy. | Held. |
| T20 | A submitted transaction is confirmed only after the configured depth (`apps/worker/src/confirmations`). The indexer rewrites a title whose block disappeared (`apps/worker` rollback tests). | Held. |
| T21 | A pledge is valid for 10 minutes, except a bank-confirmed release, which may take up to two hours and is refused past that (`apps/bank-node` signing policy). The saga compensation tests release a claim when the pledge was not signed in time. Renewal is the reconciliation job. | Held in tests. A live renewal on Preview was not part of the recorded smoke. |
| T22 | `Enforce` is refused before `enforceable_after`. The lender can cancel a listing. Both are validator tests (issue #21, #22). | Held by the validator. |
| T23 | `pledge` in `apps/api/src/titles/actions.ts` builds a transaction only for an open financing request addressed to that bank, and the custody intent is bound to that request. | Held. |
| T24 | The bank console is served by the bank node, on the bank's own origin (`apps/bank-node`). Loan rows are in the node's database, not the platform's. | Held. |
| T25 | A claim-only loan does not lock the title. The Midnight claim still refuses a second member bank. This is the design in §7.4, not a missing check. | Stated, and implemented that way. |

## What this review did not do

- It did not run the five go/no-go steps on Preprod as a single recorded script (issue #37).
- It did not walk the demo through the browser (issue #49).
- It did not treat the known hidden-text gap (white text over a visible line) as closed.
