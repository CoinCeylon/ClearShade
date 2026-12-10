#!/usr/bin/env bash
# The property tests of the title validator (#61) on more samples than `aiken check` uses by
# default. CI runs them at the default, 100 samples per property; this is the heavier run for a
# person: before a deployment, or after any change to title_rules.ak or to the generators.
#
# usage: contracts/cardano/check-properties.sh [samples] [seed]
#   samples  samples per property (default 1000)
#   seed     seed of the random generator (default 61); the same seed gives the same samples
set -euo pipefail
cd "$(dirname "$0")"
samples="${1:-1000}"
seed="${2:-61}"
echo "aiken check -m clearshade/tests/properties --max-success ${samples} --seed ${seed}"
aiken check -m "clearshade/tests/properties" --max-success "${samples}" --seed "${seed}"
