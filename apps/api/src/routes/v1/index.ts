/*
 * Everything under /v1. Each group of endpoints is a plugin in its own file in this folder, and is
 * registered here with one line. A route file reads what it needs from `app.config` and `app.deps`.
 */
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";

import { apiKeyRoutes } from "./api-keys.js";
import { authRoutes } from "./auth.js";
import { blLookupRoutes } from "./bl-lookup.js";
import { checkRoutes } from "./checks.js";
import { documentRoutes } from "./documents.js";
import { eventRoutes } from "./events.js";
import { financingRequestRoutes } from "./financing-requests.js";
import { pingRoutes } from "./ping.js";
import { titleRoutes } from "./titles.js";
import { transactionRoutes } from "./transactions.js";

export const v1Routes: FastifyPluginAsyncZod = async (app) => {
  await app.register(pingRoutes);
  await app.register(authRoutes);
  await app.register(apiKeyRoutes);
  await app.register(documentRoutes);
  await app.register(checkRoutes);
  await app.register(eventRoutes);
  await app.register(financingRequestRoutes);
  await app.register(blLookupRoutes);
  await app.register(titleRoutes);
  await app.register(transactionRoutes);
};
