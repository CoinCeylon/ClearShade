import { parseQuantity, show, unitKey } from "../normalise.js";
import { conclude, fail, field, pass, readAll, review, unreadable, type Part } from "./support.js";
import type { Rule, RuleContext } from "./types.js";

const INVOICE_QUANTITY = field("invoice", "quantity");
const INVOICE_UNIT = field("invoice", "quantityUnit");
const PACKING_QUANTITY = field("packing_list", "quantity");
const PACKING_UNIT = field("packing_list", "quantityUnit");

function decide(ctx: RuleContext): Part {
  // Two quantities are only comparable in one unit, so nothing is decided without all four values.
  const all = readAll(ctx, [INVOICE_QUANTITY, INVOICE_UNIT, PACKING_QUANTITY, PACKING_UNIT]);
  if (!all.ok) return all.part;
  const [invoiceQuantity, invoiceUnit, packingQuantity, packingUnit] = all.fields;

  const invoiceUnitKey = unitKey(invoiceUnit.value);
  if (invoiceUnitKey === undefined) return unreadable(INVOICE_UNIT, "a unit of quantity");
  const packingUnitKey = unitKey(packingUnit.value);
  if (packingUnitKey === undefined) return unreadable(PACKING_UNIT, "a unit of quantity");
  if (invoiceUnitKey !== packingUnitKey)
    return review(
      `Units differ: the invoice counts in ${show(invoiceUnit.value)} and the packing list in ${show(packingUnit.value)}`,
    );

  const invoice = parseQuantity(invoiceQuantity.value);
  if (invoice === undefined) return unreadable(INVOICE_QUANTITY, "a plain decimal quantity");
  const packing = parseQuantity(packingQuantity.value);
  if (packing === undefined) return unreadable(PACKING_QUANTITY, "a plain decimal quantity");
  return invoice === packing
    ? pass()
    : fail(
        `Invoice quantity ${show(invoiceQuantity.value)} differs from the packing list's ${show(packingQuantity.value)}`,
      );
}

/** R09: the invoice's quantity and unit equal the packing list's. Different units go to a person. */
export const r09: Rule = (ctx) =>
  conclude("R09", [decide(ctx)], "Quantity and unit match between the invoice and the packing list");
