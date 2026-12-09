//// The lock address for reference scripts (DESIGN §5.1). Every validator is published once as a
//// reference script in an output at this script's address, and nothing can ever spend it, so the
//// published scripts stay where every later transaction can reference them.

use cardano/transaction.{OutputReference, Transaction}

validator always_fail {
  spend(
    _datum: Option<Data>,
    _redeemer: Data,
    _own_ref: OutputReference,
    _self: Transaction,
  ) {
    False
  }

  else(_) {
    fail
  }
}

test always_fail_refuses_any_spend() {
  !always_fail.spend(
    None,
    Void,
    OutputReference { transaction_id: #"00", output_index: 0 },
    transaction.placeholder,
  )
}
