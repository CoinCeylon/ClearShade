/*
 * Everything under /v1. Each group of endpoints is a plugin in its own file in this folder, and is
 * registered here with one line. A route file reads what it needs from `app.config` and `app.deps`.
 */
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";

import { pingRoutes } from "./ping.js";

export const v1Routes: FastifyPluginAsyncZod = async (app) => {
  await app.register(pingRoutes);
};
