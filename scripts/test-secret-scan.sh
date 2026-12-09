#!/usr/bin/env bash
# secret_scan_detects_fake_keys: every custom gitleaks rule must catch a freshly generated fake secret.
# Fakes are built at run time in a temporary directory outside the repository; none are committed.
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
config="$repo_root/.gitleaks.toml"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

rand() { # rand <length> <alphabet>
  local n="$1" alphabet="$2" out="" i
  for ((i = 0; i < n; i++)); do out+="${alphabet:RANDOM % ${#alphabet}:1}"; done
  printf '%s' "$out"
}
alnum='ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'
bech32='qpzry9x8gf2tvdw0s3jn54khce6mua7l'

# Prefixes are split so this file itself never matches the rules.
printf 'key=%s\n' "cs_""test_$(rand 32 "$alnum")" > "$tmp/clearshade-api-key.txt"
printf 'sk=%s\n' "ed25519""_sk1$(rand 58 "$bech32")" > "$tmp/cardano-bech32-secret-key.txt"
printf '{ "type": "%s", "cborHex": "5820%s" }\n' "Payment""SigningKeyShelley_ed25519" "$(rand 64 0123456789abcdef)" \
  > "$tmp/cardano-cli-signing-key.json"
printf 'BLOCKFROST=%s\n' "pre""prod$(rand 32 "$alnum")" > "$tmp/blockfrost-project-id.txt"

failed=0
for rule in clearshade-api-key cardano-bech32-secret-key cardano-cli-signing-key blockfrost-project-id; do
  file="$(ls "$tmp/$rule".*)"
  report="$tmp/$rule.report.json"
  gitleaks dir "$file" --config "$config" --no-banner --redact --exit-code 0 \
    --report-format json --report-path "$report" >/dev/null 2>&1
  if grep -q "\"RuleID\": \"$rule\"" "$report"; then
    echo "ok   $rule"
  else
    echo "FAIL $rule: no finding" >&2
    failed=1
  fi
done
exit "$failed"
