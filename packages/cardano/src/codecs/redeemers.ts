import {
  at,
  constr,
  DatumDecodeError,
  DatumEncodeError,
  decodeAs,
  expectFields,
  readSizedBytes,
  readVariant,
  sizedBytes,
  type PlutusJson,
} from "../plutus-json.js";
import type { RegistryAction, RegistryMint, TitleAction, TitleMint } from "../types.js";
import { readOutputReference, writeOutputReference } from "./output-reference.js";
import { HASH_BYTES, KEY_HASH_BYTES } from "./sizes.js";
import { readPledge, readSaleTerms, writePledge, writeSaleTerms } from "./title.js";

/*
 * The redeemers (DESIGN §5.2 and §5.4), as contracts/cardano/lib/clearshade/redeemers.ak has them.
 * The order of the constructors there is the constructor index here:
 *
 *   RegistryMint    Bootstrap 0
 *   RegistryAction  Update 0
 *   TitleMint       Issue { seed } 0 | Retire 1
 *   TitleAction     Transfer { new_holder } 0 | Pledge { pledge } 1 | ReleasePledge 2 |
 *                   Enforce { new_holder } 3 | List { terms } 4 | CancelListing 5 | Buy 6 |
 *                   ConfirmRelease { payment_ref } 7 | Surrender 8
 *
 * In CBOR, constructors 7 and 8 take tags 1280 and 1281, not 128 and 129.
 * The `deposit` policy has no redeemer type: its handler ignores the redeemer.
 */

/** A constructor that carries no fields: its index, checked. */
function readBare(data: unknown, path: string, names: readonly string[]): number {
  const { index, fields } = readVariant(data, path);
  if (index >= names.length)
    throw new DatumDecodeError(
      path,
      `expected ${names.map((name, i) => `constructor ${i} (${name})`).join(" or ")}, got ${index}`,
    );
  expectFields(fields, 0, path);
  return index;
}

export function encodeRegistryMint(redeemer: RegistryMint): PlutusJson {
  if (redeemer.kind !== "Bootstrap") throw new DatumEncodeError("RegistryMint", "expected kind Bootstrap");
  return constr(0);
}

export function decodeRegistryMint(data: unknown): RegistryMint {
  return decodeAs("RegistryMint", data, (value, path) => {
    readBare(value, path, ["Bootstrap"]);
    return { kind: "Bootstrap" };
  });
}

export function encodeRegistryAction(redeemer: RegistryAction): PlutusJson {
  if (redeemer.kind !== "Update") throw new DatumEncodeError("RegistryAction", "expected kind Update");
  return constr(0);
}

export function decodeRegistryAction(data: unknown): RegistryAction {
  return decodeAs("RegistryAction", data, (value, path) => {
    readBare(value, path, ["Update"]);
    return { kind: "Update" };
  });
}

export function encodeTitleMint(redeemer: TitleMint): PlutusJson {
  switch (redeemer.kind) {
    case "Issue":
      return constr(0, [writeOutputReference(redeemer.seed, "seed")]);
    case "Retire":
      return constr(1);
    default:
      throw new DatumEncodeError("TitleMint", "expected kind Issue or Retire");
  }
}

export function decodeTitleMint(data: unknown): TitleMint {
  return decodeAs("TitleMint", data, (value, path): TitleMint => {
    const { index, fields } = readVariant(value, path);
    switch (index) {
      case 0: {
        const [seed] = expectFields(fields, 1, path);
        return { kind: "Issue", seed: readOutputReference(seed, at(path, "seed")) };
      }
      case 1:
        expectFields(fields, 0, path);
        return { kind: "Retire" };
      default:
        throw new DatumDecodeError(path, `expected constructor 0 (Issue) or 1 (Retire), got ${index}`);
    }
  });
}

/** The constructors of `TitleAction`, in the order of redeemers.ak. */
export const TITLE_ACTIONS = [
  "Transfer",
  "Pledge",
  "ReleasePledge",
  "Enforce",
  "List",
  "CancelListing",
  "Buy",
  "ConfirmRelease",
  "Surrender",
] as const satisfies readonly TitleAction["kind"][];

export function encodeTitleAction(action: TitleAction): PlutusJson {
  switch (action.kind) {
    case "Transfer":
      return constr(0, [sizedBytes(action.newHolder, KEY_HASH_BYTES, "new_holder")]);
    case "Pledge":
      return constr(1, [writePledge(action.pledge, "pledge")]);
    case "ReleasePledge":
      return constr(2);
    case "Enforce":
      return constr(3, [sizedBytes(action.newHolder, KEY_HASH_BYTES, "new_holder")]);
    case "List":
      return constr(4, [writeSaleTerms(action.terms, "terms")]);
    case "CancelListing":
      return constr(5);
    case "Buy":
      return constr(6);
    case "ConfirmRelease":
      return constr(7, [sizedBytes(action.paymentRef, HASH_BYTES, "payment_ref")]);
    case "Surrender":
      return constr(8);
    default:
      throw new DatumEncodeError("TitleAction", `expected a kind among ${TITLE_ACTIONS.join(", ")}`);
  }
}

export function decodeTitleAction(data: unknown): TitleAction {
  return decodeAs("TitleAction", data, (value, path): TitleAction => {
    const { index, fields } = readVariant(value, path);
    const one = () => expectFields(fields, 1, path)[0];
    const none = () => expectFields(fields, 0, path);
    switch (index) {
      case 0:
        return { kind: "Transfer", newHolder: readSizedBytes(one(), KEY_HASH_BYTES, at(path, "new_holder")) };
      case 1:
        return { kind: "Pledge", pledge: readPledge(one(), at(path, "pledge")) };
      case 2:
        none();
        return { kind: "ReleasePledge" };
      case 3:
        return { kind: "Enforce", newHolder: readSizedBytes(one(), KEY_HASH_BYTES, at(path, "new_holder")) };
      case 4:
        return { kind: "List", terms: readSaleTerms(one(), at(path, "terms")) };
      case 5:
        none();
        return { kind: "CancelListing" };
      case 6:
        none();
        return { kind: "Buy" };
      case 7:
        return {
          kind: "ConfirmRelease",
          paymentRef: readSizedBytes(one(), HASH_BYTES, at(path, "payment_ref")),
        };
      case 8:
        none();
        return { kind: "Surrender" };
      default:
        throw new DatumDecodeError(
          path,
          `expected a constructor from 0 (${TITLE_ACTIONS[0]}) to 8 (${TITLE_ACTIONS[8]}), got ${index}`,
        );
    }
  });
}
