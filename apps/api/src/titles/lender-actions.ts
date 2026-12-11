/*
 * What a lender does with a pledge it holds (issue #43, items 8 and 9; DESIGN §7.2).
 *
 *   enforce         after `enforceable_after`, the lender takes the title: Pledged → Active with a
 *                   holder the lender names.
 *   releasePledge   the loan was repaid early: Pledged → Active, the holder unchanged.
 *
 * Both are for the bank whose node asked for the Pledge that is on the title now, and for nobody
 * else: the platform reads that from its own record of the Pledge it built. Only the loan's
 * one-time key (a witness from the bank's node) and the fee sponsor sign; the holder does not.
 *
 * Enforce before `enforceable_after` is refused twice: here, by the platform's clock, and by the
 * builder, by the chain's. No setting, and no demo mode, changes either.
 */
import {
  buildEnforce,
  buildReleasePledge,
  findTitleUtxo,
  NotYetEnforceableError,
  type BuiltTx,
} from "@clearshade/cardano";

import { ProblemError } from "../errors.js";
import { finalise, type TransactionRow } from "../transactions/service.js";
import { refusal } from "./actions.js";
import { lenderOrganisationOf } from "./parties.js";
import type { SaleDeps } from "./sale-actions.js";

const problem = (slug: ConstructorParameters<typeof ProblemError>[0], detail: string) =>
  new ProblemError(slug, { detail });

export function createLenderActions(deps: SaleDeps) {
  const { db, chain, contracts, now } = deps;
  const reader = { provider: chain, deployment: contracts };

  /** The pledge on the title now, when the caller's bank is its lender; otherwise the refusal. */
  async function pledgeOf(titleId: string, bankOrganisationId: string) {
    let current;
    try {
      current = await findTitleUtxo(reader, titleId);
    } catch (error) {
      const known = refusal(error);
      // A title the chain does not have is nobody's pledge: the same answer as someone else's.
      throw known instanceof ProblemError && known.slug === "title-state"
        ? problem("forbidden", "This title is not pledged to the caller's bank.")
        : known;
    }
    const { status } = current.datum;
    const pledge = status.kind === "Active" ? null : status.pledge;
    const lender = pledge === null ? undefined : await lenderOrganisationOf(db, titleId, pledge.lender);
    // Whether a title is listed or pledged is public on Cardano; whose pledge it is, is not.
    if (pledge !== null && lender !== bankOrganisationId)
      throw problem("forbidden", "This title is not pledged to the caller's bank.");
    if (status.kind === "Listed")
      throw problem("cancel-listing-first", "The title is listed: cancel the listing first.");
    if (pledge === null) throw problem("not-pledged", "The title carries no pledge.");
    return pledge;
  }

  async function build(
    bankOrganisationId: string,
    lenderKey: string,
    make: (context: Parameters<typeof buildEnforce>[0]) => Promise<BuiltTx>,
    requestId?: string,
  ): Promise<TransactionRow> {
    const { row } = await deps.reserveAndBuild(async (context) => ({
      built: await make(context),
      // The one-time key of the loan, from the bank's node. The fee sponsor signs last.
      signers: [
        {
          keyHash: lenderKey,
          role: "lender" as const,
          source: "external" as const,
          organisationId: bankOrganisationId,
        },
      ],
      createdByOrg: bankOrganisationId,
      result: null,
    }));
    return finalise(deps.transactions, row.id, requestId);
  }

  return {
    /** Item 8: the Enforce, for the lender's node to check and sign. */
    async enforce(input: {
      bankOrganisationId: string;
      titleId: string;
      newHolder: string;
      requestId?: string;
    }): Promise<TransactionRow> {
      const pledge = await pledgeOf(input.titleId, input.bankOrganisationId);
      const notYet = () =>
        problem(
          "not-yet-enforceable",
          // The time is in the pledge on Cardano, and the lender set it.
          `The pledge can be enforced from ${new Date(Number(pledge.enforceableAfter)).toISOString()}.`,
        );
      if (BigInt(now().getTime()) < pledge.enforceableAfter) throw notYet();
      try {
        return await build(
          input.bankOrganisationId,
          pledge.lender,
          (context) => buildEnforce(context, { titleId: input.titleId, newHolder: input.newHolder }),
          input.requestId,
        );
      } catch (error) {
        // The chain's clock is behind the platform's: the chain's decides.
        if (error instanceof NotYetEnforceableError) throw notYet();
        throw error;
      }
    },

    /** Item 9: the ReleasePledge after an early repayment, for the lender's node to check and sign. */
    async releasePledge(input: {
      bankOrganisationId: string;
      titleId: string;
      requestId?: string;
    }): Promise<TransactionRow> {
      const pledge = await pledgeOf(input.titleId, input.bankOrganisationId);
      return build(
        input.bankOrganisationId,
        pledge.lender,
        (context) => buildReleasePledge(context, { titleId: input.titleId }),
        input.requestId,
      );
    },
  };
}
