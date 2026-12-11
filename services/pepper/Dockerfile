# Kamui pepper service. Built from repository root as context:
#   docker build --platform linux/amd64 -f services/pepper/Dockerfile -t kamui-pepper:<tag> .
#
# The image holds no key and no configuration: the key stays in AWS KMS or Google Cloud KMS and
# every setting arrives as an environment variable (see .env.example). The service listens on
# PORT (8787 here; Cloud Run sets its own). No .env file is copied in, so Bun's
# automatic .env loading finds nothing.

# The base is a build argument so a build can pin it by digest (images.yml does).
ARG BUN_IMAGE=oven/bun:1.4.4-slim

# Stage 1: production dependencies only, exactly as locked.
FROM ${BUN_IMAGE} AS deps
WORKDIR /workspace
COPY package.json bun.lock ./
COPY packages/shared/package.json packages/shared/
COPY sdk/package.json sdk/
COPY keychain/package.json keychain/
COPY services/backend/package.json services/backend/
COPY services/pepper/package.json services/pepper/
COPY apps/demo-dapp/package.json apps/demo-dapp/
COPY contracts/scripts/package.json contracts/scripts/
COPY infra/aws/registry-admin/package.json infra/aws/registry-admin/
RUN bun install --frozen-lockfile --production --filter kamui-pepper-service

# Stage 2: the runtime image. Same pinned base, source and dependencies, nothing else.
FROM ${BUN_IMAGE}
ENV NODE_ENV=production
WORKDIR /workspace
COPY --from=deps /workspace/node_modules ./node_modules
COPY --from=deps /workspace/services/pepper/node_modules ./services/pepper/node_modules
COPY packages/shared ./packages/shared
COPY services/pepper/package.json ./services/pepper/package.json
COPY services/pepper/src ./services/pepper/src
WORKDIR /workspace/services/pepper
# Normalize source permissions only; runtime KMS settings/secrets are never copied.
RUN chmod -R a+rX /workspace/packages/shared /workspace/services/pepper/src && chmod a+r /workspace/services/pepper/package.json
# The base image ships an unprivileged user `bun` (uid 1000).
USER bun
EXPOSE 8787
CMD ["bun", "run", "src/index.ts"]
