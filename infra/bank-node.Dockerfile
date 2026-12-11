# The bank node's image (#40): one image, three configurations (Bank A, B and C).
# Built from the repository root, by `pnpm banks:up` or by hand:
#
#   docker build -f infra/bank-node.Dockerfile -t clearshade/bank-node:0.1.0 .
#
# It holds the built node (apps/bank-node), the built console (apps/bank-console), which the node
# serves from the same origin, and the compiled registry contract (contracts/midnight/managed).
# No secret is in the image: keys are mounted at run time, read-only.

# The Node.js release the repository is developed and tested on (.nvmrc: 22).
FROM node:22.23.5-slim AS base
ENV PNPM_HOME=/pnpm
ENV PATH=$PNPM_HOME:$PATH
ENV CI=true
# pnpm, at the version and checksum package.json names.
RUN corepack enable
WORKDIR /repo

# Only the packages the bank node and its console need: manifests in out/json, sources in out/full.
FROM base AS pruned
COPY . .
RUN pnpm dlx turbo@2.11.14 prune @clearshade/bank-node @clearshade/bank-console --docker

FROM base AS build
COPY --from=pruned /repo/.npmrc ./
COPY --from=pruned /repo/out/json/ ./
RUN pnpm install --frozen-lockfile
COPY --from=pruned /repo/out/full/ ./
RUN pnpm turbo run build --filter=@clearshade/bank-node --filter=@clearshade/bank-console
# What is needed to run, without what was needed to build.
RUN pnpm install --frozen-lockfile --prod

FROM node:22.23.5-slim AS run
ENV NODE_ENV=production
# Inside a container the node listens on every interface; Compose publishes it on 127.0.0.1 only.
ENV HOST=0.0.0.0
ENV CONSOLE_DIST=/app/apps/bank-console/dist
WORKDIR /app
COPY --from=build --chown=node:node /repo/ ./
# Where a named volume per bank holds the Midnight private state and the wallet's synced state:
# the same place, relative to the node, as in a checkout (../../.data/bank-<x>).
RUN mkdir -p .data/bank-a .data/bank-b .data/bank-c && chown -R node:node .data
# Never root: `node` is the unprivileged user of the official image (uid 1000).
USER node
WORKDIR /app/apps/bank-node
HEALTHCHECK --interval=10s --timeout=5s --start-period=20s --retries=12 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + process.env.PORT + '/healthz').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
# The migrations first (safe to repeat), then the node.
CMD ["sh", "-c", "node dist/cli/migrate.js && exec node dist/server.js"]
