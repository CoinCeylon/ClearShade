//// Property tests of the `title` validator (#61, DESIGN §5.7), on `aiken/fuzz` v3 and the
//// generators of `clearshade/fuzzers`. Each property runs on 100 random samples by default
//// (`aiken check`), and on as many as asked with `--max-success` (see `check-properties.sh`).
////
//// A property marked `fail` passes only when the spend rules refuse every sample; one accepted
//// sample makes it fail, and Aiken prints that sample, simplified, as the counterexample. A
//// refusal may be a False or a halt, so such a property also passes when the samples are
//// refused for a reason other than the intended one. Three things guard against that: the
//// samples are built from valid transactions with one thing wrong (`prop_valid_baselines_accepted`
//// runs the same valid generator and requires every sample to pass); the generator checks at
//// the end of this module assert that each sample is what its generator claims; and each
//// property was seen to fail when the rule it guards was broken (contracts/cardano/COVERAGE.md).

use aiken/collection/list
use aiken/fuzz
use aiken/primitive/string
use cardano/assets
use cardano/transaction.{InlineDatum}
use clearshade/fixtures
use clearshade/fuzzers.{Case}
use clearshade/redeemers.{
  Buy, CancelListing, ConfirmRelease, Enforce, List, ReleasePledge, Surrender,
  TitleAction, Transfer,
}
use clearshade/testkit
use clearshade/types.{Active, Listed, Pledged, TitleDatum}
use clearshade/utils

// --- Helpers -----------------------------------------------------------------

fn redeemer_name(redeemer: TitleAction) -> String {
  when redeemer is {
    Transfer { .. } -> @"Transfer"
    redeemers.Pledge { .. } -> @"Pledge"
    ReleasePledge -> @"ReleasePledge"
    Enforce { .. } -> @"Enforce"
    List { .. } -> @"List"
    CancelListing -> @"CancelListing"
    Buy -> @"Buy"
    ConfirmRelease { .. } -> @"ConfirmRelease"
    Surrender -> @"Surrender"
  }
}

fn status_name(d: TitleDatum) -> String {
  when d.status is {
    Active -> @"Active"
    Pledged { .. } -> @"Pledged"
    Listed { pledge: None, .. } -> @"Listed"
    Listed { pledge: Some(_), .. } -> @"Listed with pledge"
  }
}

// --- Property A --------------------------------------------------------------

/// T2. No accepted spend changes `version`, `carrier`, `bl_commitment` or `doc_commitment`:
/// every sample changes at least one of them in the continuing output, everybody signs, and
/// every sample must be refused.
test prop_immutable_fields_never_change(
  c via fuzzers.immutable_field_mutation(),
) fail {
  testkit.run(fuzzers.scenario(c))
}

// --- Property B --------------------------------------------------------------

/// T2, T3. A pledge disappears only through `ReleasePledge`, `Enforce`, `Buy` or
/// `ConfirmRelease`: every sample spends a title that holds a pledge with `Transfer`, `Pledge`,
/// `List`, `CancelListing` or `Surrender` and drops or replaces the pledge, everybody signs,
/// and every sample must be refused.
test prop_pledge_cleared_only_by_allowed_redeemers(
  c via fuzzers.pledge_escape(),
) fail {
  testkit.run(fuzzers.scenario(c))
}

// --- Property C --------------------------------------------------------------

/// T22 among others. The rules are not over-strict: a random valid spend with any of the nine redeemers, signed
/// by exactly the keys the design requires, is always accepted. The labels show how the
/// samples spread over the redeemers.
test prop_valid_baselines_accepted(c via fuzzers.valid_case()) {
  fuzz.label(redeemer_name(c.redeemer))
  testkit.run(fuzzers.scenario(c))
}

// --- Other must-reject properties --------------------------------------------

/// T6. A valid spend whose continuing output gains a staking part or a junk token, or loses
/// one lovelace, is always refused.
test prop_output_tampering_rejected(c via fuzzers.output_tampering()) fail {
  testkit.run(fuzzers.scenario(c))
}

/// T13, T22. A valid spend from which one required key is missing is always refused, whoever
/// else signs. (`CancelListing` is not in this family: see `fuzzers.missing_signer`.)
test prop_missing_signer_rejected(c via fuzzers.missing_signer()) fail {
  testkit.run(fuzzers.scenario(c))
}

// --- Generator checks --------------------------------------------------------

/// The samples of property A are what they claim: not `Surrender`, signed by everybody, with
/// at least one immutable field changed between the input and the continuing output.
test prop_immutable_cases_change_an_immutable_field(
  c via fuzzers.immutable_field_mutation(),
) {
  fuzz.label(redeemer_name(c.redeemer))
  and {
    c.redeemer != Surrender,
    c.signers == fuzzers.everybody,
    fuzzers.immutables(c.output) != fuzzers.immutables(c.input),
  }
}

/// Two in three samples of property A are valid apart from the change: with the four fields put
/// back, the validator accepts them. So what refuses them is the change and nothing else.
test prop_immutable_cases_are_otherwise_valid(
  c via fuzzers.immutable_field_mutation_of_valid(),
) {
  let restored = Case {
    ..c,
    output: TitleDatum {
      ..c.output,
      version: c.input.version,
      carrier: c.input.carrier,
      bl_commitment: c.input.bl_commitment,
      doc_commitment: c.input.doc_commitment,
    },
  }
  and {
    fuzzers.immutables(c.output) != fuzzers.immutables(c.input),
    testkit.run(fuzzers.scenario(restored)),
  }
}

/// The samples of property B are what they claim: the input holds a pledge, the redeemer is
/// one of the five that may not clear it, everybody signs, and the pledge is burned with the
/// title or is not the one the output carries. The labels show the spread of the attempts.
test prop_pledge_cases_drop_or_replace_the_pledge(c via fuzzers.pledge_escape()) {
  fuzz.label(
    string.concat(
      redeemer_name(c.redeemer),
      string.concat(@" on ", status_name(c.input)),
    ),
  )
  let held = testkit.pledge_of(c.input)
  and {
    held != None,
    list.has(
      [@"Transfer", @"Pledge", @"List", @"CancelListing", @"Surrender"],
      redeemer_name(c.redeemer),
    ),
    c.signers == fuzzers.everybody,
    c.redeemer == Surrender || testkit.pledge_of(c.output) != held,
  }
}

/// `fuzzers.scenario` builds what the case says, for any case at all: the datum, the redeemer,
/// the signers and the validity range are the case's; the title is the only input at the title
/// script; `Surrender` burns the token and leaves no output there; every other redeemer leaves
/// exactly one output with the title script as payment credential, carrying the case's datum.
test prop_scenario_matches_its_case(c via fuzzers.wild_case()) {
  let s = fuzzers.scenario(c)
  let at_script = utils.has_script_credential(_, fixtures.title_policy)
  let outputs_at_script = list.filter(s.tx.outputs, at_script)
  let inputs_at_script = list.filter(s.tx.inputs, fn(i) { at_script(i.output) })
  let burn = assets.from_asset(fixtures.title_policy, fixtures.title_name, -1)
  and {
    s.datum == c.input,
    s.redeemer == c.redeemer,
    s.tx.extra_signatories == c.signers,
    s.tx.validity_range == c.validity,
    list.length(inputs_at_script) == 1,
    if c.redeemer == Surrender {
      outputs_at_script == [] && s.tx.mint == burn
    } else {
      when outputs_at_script is {
        [out] -> out.datum == InlineDatum(c.output) && s.tx.mint == assets.zero
        _ -> False
      }
    },
  }
}
