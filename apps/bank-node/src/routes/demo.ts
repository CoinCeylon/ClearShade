/*
 * The demo faucet (#39): test tUSD-D for an importer's wallet, so the atomic swap can be shown.
 * Only on Bank C, the bank that issues tUSD-D, and only when DEMO_MODE is true: on any other
 * node, or with demo mode off, the route does not exist.
 *
 * It is called from the web app, a page of another origin, so it is the one route of the node
 * that answers a cross-origin request, and only the web app's origin. It needs no session: it
 * makes a test token of no value, a bounded quantity at a time, a few times a minute. The mint
 * transaction is built by the platform and checked by the signing policy like any other.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";

import { createRateLimiter } from "../auth/rate-limit.js";
import { addressHex } from "../chain/address.js";
import type { ConsoleDeps } from "../console/context.js";
import { ActionConflict, checkAndSign, PolicyRefused } from "../console/flow.js";
import { conflict, forbidden, rateLimited } from "../http/errors.js";
import { checkTokenMoveTx } from "../policy/signing-policy.js";

/** The most one call mints, in base units (two decimal places): 100,000.00 tUSD-D. */
export const MAX_MINT = 10_000_000;

const Mint = z.strictObject({
  recipient: z.string().regex(/^addr_test1[02-9ac-hj-np-z]{50,110}$/),
  /** Base units of tUSD-D. */
  quantity: z.number().int().min(1).max(MAX_MINT),
});

/** Whether this node has the faucet at all. */
export const hasFaucet = (deps: ConsoleDeps): boolean =>
  deps.bankId === "bank-c" && deps.demoMode && deps.deposit != null && deps.webOrigin !== undefined;

export function demoRoutes(
  instance: FastifyInstance,
  options: { console: ConsoleDeps },
  done: () => void,
): void {
  const app = instance.withTypeProvider<ZodTypeProvider>();
  const deps = options.console;
  if (!hasFaucet(deps) || !deps.deposit || deps.webOrigin === undefined) {
    done();
    return;
  }
  const { deposit, webOrigin } = deps;
  const limiter = createRateLimiter({ limit: 6, windowMs: 60_000, now: deps.saga.clock });
  const config = { access: "public" } as const;

  /** The allow headers, for the web app's origin and no other. Returns whether the origin is the web app's. */
  const cors = (request: FastifyRequest, reply: FastifyReply): boolean => {
    void reply.header("vary", "Origin");
    if (request.headers.origin !== webOrigin) return false;
    void reply
      .header("access-control-allow-origin", webOrigin)
      .header("access-control-allow-methods", "POST")
      .header("access-control-allow-headers", "content-type");
    return true;
  };

  app.options("/demo/tusd-mint", { config }, (request, reply) => {
    cors(request, reply);
    return reply.code(204).send();
  });

  app.post(
    "/demo/tusd-mint",
    {
      config,
      schema: {
        tags: ["Demo"],
        body: Mint,
        response: {
          200: z.strictObject({ txHash: z.string().regex(/^[0-9a-f]{64}$/), quantity: z.number().int() }),
        },
      },
    },
    async (request, reply) => {
      // A browser page of any other origin is refused; so is a page that hides its origin.
      if (!cors(request, reply)) throw forbidden("The faucet answers the ClearShade web app only.");
      const limit = limiter.take(request.ip);
      if (!limit.allowed) throw rateLimited(limit.retryAfterSeconds);

      const member = deps.keys.cardanoMemberKey();
      const { recipient, quantity } = request.body;
      request.actor = "demo-faucet";
      try {
        const tx = await checkAndSign(deps, {
          kind: "tusd_mint",
          build: () =>
            deps.platform.requestTusdMintTransaction({ recipient, quantity }, `mint:${request.id}`),
          check: (cbor, facts) =>
            checkTokenMoveTx(cbor, {
              ...facts,
              unit: deposit.unit,
              quantity: BigInt(quantity),
              requiredSigners: [member.keyHash],
              address: addressHex(recipient),
            }),
          sign: (cbor) => member.sign(cbor, { actor: "demo-faucet", requestId: request.id }),
          witnessKey: `mint:${request.id}:witness`,
          extraReferences: [deposit.scriptRef],
        });
        request.auditTx = tx.txHash;
        void reply.header("cache-control", "no-store");
        return { txHash: tx.txHash, quantity };
      } catch (error) {
        if (error instanceof PolicyRefused)
          throw conflict("The mint transaction was refused and was not signed.");
        if (error instanceof ActionConflict) throw conflict("This node cannot mint as it is set up.");
        throw error;
      }
    },
  );

  done();
}
