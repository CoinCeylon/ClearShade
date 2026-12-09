# Security policy

ClearShade is a hackathon build (UniHack 2026). It runs on **test networks only**: Cardano Preprod, Midnight Preview and local development networks. It holds **no real funds**, and its key custody is a demo, not a production custody service. See [Demo limits](README.md#demo-limits).

## Reporting a vulnerability

Please report security problems privately, not in a public issue:

1. Use GitHub's **private vulnerability reporting** on this repository (Security tab, "Report a vulnerability"). A repository admin enables it under Settings, Security.
2. Include what you found, how to reproduce it, and what an attacker could do with it.

We aim to acknowledge a report within 48 hours during the event. Please do not test against other people's wallets or data, and do not run denial-of-service tests against the shared test networks.

## In scope

- The Aiken validators in `contracts/cardano` (`registry`, `title`, `deposit`) and the Compact contract in `contracts/midnight`.
- The platform API, worker, bank node and web apps in `apps/`, and the shared packages in `packages/`.
- Anything that lets a party move, pledge, release or enforce a title without the signatures the design requires, finance the same shipment twice, or learn private financing data (see the threat model in [DESIGN.md §12](docs/DESIGN.md#12-security-and-threat-model)).
- Secrets committed to the repository.

## Out of scope

- Findings that need real funds or mainnet: nothing here runs on mainnet.
- The demo custody module's lack of hardware-backed key storage (a stated demo limit).
- Third-party services (Blockfrost, Koios, Midnight Preview infrastructure, the Anthropic API).

## Secrets

Never commit seed phrases, private keys or API keys (UniHack rule). Keys live in `.keys/`, local configuration in `.env`, and runtime state in `.data/`; all three are git-ignored. A gitleaks pre-commit hook blocks known secret formats. If a secret is ever committed, **rotate it first** (new key, new faucet funds, new Blockfrost or Anthropic key), then purge it from history. Deleting the file in a new commit is not enough.
