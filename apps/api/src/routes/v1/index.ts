/*
 * Everything under /v1. Each group of endpoints is a plugin in its own file in this folder, and is
 * registered here with one line. A route file reads what it needs from `app.config` and `app.deps`.
 */
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";

import { adminRoutes } from "./admin.js";
import { apiKeyRoutes } from "./api-keys.js";
import { authRoutes } from "./auth.js";
import { blLookupRoutes } from "./bl-lookup.js";
import { checkRoutes } from "./checks.js";
import { documentRoutes } from "./documents.js";
import { eventRoutes } from "./events.js";
import { financingRequestRoutes } from "./financing-requests.js";
import { listingRoutes } from "./listings.js";
import { pledgeRoutes } from "./pledges.js";
import { surrenderRoutes } from "./surrender.js";
import { organisationRoutes } from "./organisations.js";
import { pingRoutes } from "./ping.js";
import { titleRoutes } from "./titles.js";
import { transactionRoutes } from "./transactions.js";
import { walletRoutes } from "./wallet.js";
import { webhookRoutes } from "./webhooks.js";

export const v1Routes: FastifyPluginAsyncZod = async (app) => {
  await app.register(pingRoutes);
  await app.register(adminRoutes);
  await app.register(authRoutes);
  await app.register(apiKeyRoutes);
  await app.register(documentRoutes);
  await app.register(checkRoutes);
  await app.register(eventRoutes);
  await app.register(financingRequestRoutes);
  await app.register(blLookupRoutes);
  await app.register(titleRoutes);
  await app.register(transactionRoutes);
  await app.register(organisationRoutes);
  await app.register(walletRoutes);
  await app.register(webhookRoutes);
  await app.register(listingRoutes);
  await app.register(pledgeRoutes);
  await app.register(surrenderRoutes);
};
