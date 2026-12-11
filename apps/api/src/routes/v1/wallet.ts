/*
 * An organisation's own wallet (#43, #47): the importer signs its Buy with its own CIP-30 wallet,
 * and the platform has to know which organisation that wallet's key belongs to.
 *
 *   GET  /v1/me/wallet             the wallet the caller's organisation linked, or null
 *   POST /v1/me/wallet/challenge   a nonce for the wallet to sign
 *   POST /v1/me/wallet             the wallet's signature: links it
 *
 * Linking is proof of control, checked in wallets/link.ts. A key the platform holds in custody, or
 * one another organisation linked, cannot be linked. An organisation has one wallet; linking
 * another replaces it. Only the key hash and the address are kept.
 */
import type { FastifyPluginCallbackZod } from "fastify-type-provider-zod";
import { z } from "zod";

import { audit } from "../../auth/audit.js";
import { organisationOfKeyHash } from "../../custody/index.js";
import { databaseErrorCode } from "../../db/cli.js";
import { organisationWallets } from "../../db/schema.js";
import { ProblemError, problemResponses, validationError } from "../../errors.js";
import { linkedWalletOf } from "../../titles/parties.js";
import { issueNonce, paymentKeyHashOf, verifyWalletProof, WalletLinkError } from "../../wallets/link.js";

const Address = z
  .string()
  .regex(/^addr_test1[02-9ac-hj-np-z]{50,110}$/)
  .describe("The wallet's address on a test network.");
const hexText = z.string().regex(/^(?:[0-9a-f]{2})+$/);

const LinkedWallet = z.strictObject({
  keyHash: z.string().regex(/^[0-9a-f]{56}$/),
  address: z.string(),
  linkedAt: z.iso.datetime(),
});
const Linked = z
  .strictObject({ wallet: LinkedWallet.nullable() })
  .describe("The wallet the caller's organisation linked, or null.");
const Challenge = z
  .strictObject({ nonce: z.string().regex(/^[0-9a-f]{32}$/), expiresAt: z.iso.datetime() })
  .describe("A nonce for the wallet to sign in the link line.");
const LinkBody = z.strictObject({
  address: Address,
  nonce: z.string().regex(/^[0-9a-f]{32,64}$/),
  signature: hexText
    .max(4096)
    .describe("COSE_Sign1, in hexadecimal: what CIP-30 `signData` returns as `signature`."),
  key: hexText.max(4096).describe("COSE_Key, in hexadecimal: what `signData` returns as `key`."),
});

const SECURITY = [{ session: [] }];

export const walletRoutes: FastifyPluginCallbackZod = (app, _options, done) => {
  const { db } = app.deps;
  const secret = app.config.SESSION_SECRET;

  app.get(
    "/me/wallet",
    {
      config: { permission: "wallet:link" },
      schema: {
        tags: ["Titles"],
        summary: "The wallet the caller's organisation linked, or null.",
        security: SECURITY,
        response: { 200: Linked, ...problemResponses(401, 403) },
      },
    },
    async (request) => {
      const principal = request.principal;
      if (principal.kind !== "user") throw new ProblemError("forbidden");
      const wallet = await linkedWalletOf(db, principal.organisationId);
      return {
        wallet:
          wallet === undefined
            ? null
            : { keyHash: wallet.keyHash, address: wallet.address, linkedAt: wallet.linkedAt.toISOString() },
      };
    },
  );

  app.post(
    "/me/wallet/challenge",
    {
      config: { permission: "wallet:link" },
      schema: {
        tags: ["Titles"],
        summary: "A nonce for the wallet to sign, to prove the caller controls its key.",
        security: SECURITY,
        body: z.strictObject({ address: Address }),
        response: { 200: Challenge, ...problemResponses(400, 401, 403) },
      },
    },
    (request) => {
      const principal = request.principal;
      if (principal.kind !== "user") throw new ProblemError("forbidden");
      if (paymentKeyHashOf(request.body.address) === undefined)
        throw validationError([{ path: "address", message: "not a test-network address of a key" }]);
      const issued = issueNonce(secret, principal.organisationId, request.body.address, app.now());
      return { nonce: issued.nonce, expiresAt: issued.expiresAt.toISOString() };
    },
  );

  app.post(
    "/me/wallet",
    {
      config: { permission: "wallet:link" },
      schema: {
        tags: ["Titles"],
        summary: "Link the wallet: its CIP-8 signature over the link line with the nonce.",
        security: SECURITY,
        body: LinkBody,
        response: {
          200: LinkedWallet.describe(
            "The wallet is linked: its key is the organisation's own key from now on.",
          ),
          ...problemResponses(400, 401, 403, 409, 422),
        },
      },
    },
    async (request) => {
      const principal = request.principal;
      if (principal.kind !== "user") throw new ProblemError("forbidden");
      const { address } = request.body;
      let keyHash: string;
      try {
        keyHash = verifyWalletProof(
          secret,
          { organisationId: principal.organisationId, ...request.body },
          app.now(),
        );
      } catch (error) {
        if (!(error instanceof WalletLinkError)) throw error;
        await audit(
          request,
          "wallet.link",
          { type: "organisation", id: principal.organisationId },
          "denied",
          {
            reason: error.code,
          },
        );
        throw new ProblemError("invalid-witness", {
          title: "The wallet's signature was not accepted",
          detail: error.message,
        });
      }
      // A key the platform holds for someone is not anybody's own wallet.
      if ((await organisationOfKeyHash(db, keyHash)) !== undefined)
        throw new ProblemError("conflict", { detail: "This key cannot be linked." });
      const now = app.now();
      try {
        await db
          .insert(organisationWallets)
          .values({
            organisationId: principal.organisationId,
            keyHash,
            address,
            linkedByUser: principal.userId,
            linkedAt: now,
          })
          .onConflictDoUpdate({
            target: organisationWallets.organisationId,
            set: { keyHash, address, linkedByUser: principal.userId, linkedAt: now },
          });
      } catch (error) {
        // The key is another organisation's wallet.
        if (databaseErrorCode(error) === "23505")
          throw new ProblemError("conflict", { detail: "This key cannot be linked." });
        throw error;
      }
      await audit(request, "wallet.link", { type: "organisation", id: principal.organisationId }, "success", {
        keyHash,
      });
      return { keyHash, address, linkedAt: now.toISOString() };
    },
  );
  done();
};
