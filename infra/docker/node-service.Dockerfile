# One image recipe for the Node services (api, worker, auth-edge, control-plane), and the
# migration image the release pipeline runs before each deploy (ADR 0015 sections 6, 9).
# Build from the repository root, for ARM64 (the ECS tasks run on Graviton):
#
#   docker build -f infra/docker/node-service.Dockerfile --build-arg APP=api -t edusaas-api .
#   docker build -f infra/docker/node-service.Dockerfile --target migrate -t edusaas-migrate .
#
# Push by digest and pass the digest to Terraform (never a moving tag).
FROM node:22-bookworm-slim AS base
RUN corepack enable

FROM base AS build
ARG APP=api
WORKDIR /repo
COPY . .
RUN pnpm install --frozen-lockfile \
 && pnpm turbo run build --filter=@edusaas/${APP}... \
 && pnpm deploy --filter=@edusaas/${APP} --prod /out

# Migrations, tenant:move and tenant:restore run from the built workspace (they use tsx).
FROM base AS migrate
WORKDIR /repo
COPY . .
RUN pnpm install --frozen-lockfile \
 && pnpm turbo run build --filter=@edusaas/db... \
 && chown -R node:node /repo
ENV NODE_ENV=production
USER node
CMD ["pnpm", "--filter", "@edusaas/db", "migrate", "all", "latest"]

FROM base AS service
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /out .
USER node
# SIGTERM reaches node directly (exec form), so the API drains (ADR 0015 section 6).
CMD ["node", "dist/main.js"]
