# Build from repository root. .dockerignore excludes all local credentials/data.
# The base is a build argument so a build can pin it by digest (images.yml does).
ARG BUN_IMAGE=oven/bun:1.4.4-slim
FROM ${BUN_IMAGE} AS build
WORKDIR /workspace
COPY package.json bun.lock ./
COPY packages/shared/package.json packages/shared/
COPY sdk/package.json sdk/
COPY keychain/package.json keychain/
COPY services/backend/package.json services/backend/
COPY services/pepper/package.json services/pepper/
COPY apps/demo-dapp/package.json apps/demo-dapp/
COPY contracts/scripts/package.json contracts/scripts/
COPY infra/registry-admin/package.json infra/registry-admin/
RUN bun install --frozen-lockfile --filter kamui-keychain --filter @starknetfoundation/kamui-sdk
COPY packages/shared/src ./packages/shared/src
COPY sdk/src ./sdk/src
COPY keychain/src ./keychain/src
COPY keychain/server-config.ts ./keychain/server-config.ts
COPY keychain/scripts ./keychain/scripts
COPY keychain/prover ./keychain/prover
WORKDIR /workspace/keychain
RUN bun scripts/prover-assets.ts --check && bun scripts/compress-assets.ts && bun scripts/build-production.ts

FROM ${BUN_IMAGE}
ENV NODE_ENV=production HOST=0.0.0.0 PORT=5173
WORKDIR /app
COPY --from=build /workspace/keychain/dist ./dist
COPY --from=build /workspace/keychain/prover ./prover
COPY packages/shared ./node_modules/@kamui/shared
COPY keychain/server.ts keychain/server-config.ts keychain/theme-config.ts keychain/index.html keychain/style.css ./
COPY keychain/theme ./theme
# server-config.ts reads the list of languages from here.
COPY keychain/src/i18n ./src/i18n
COPY presets ./presets
COPY LICENSE ./LICENSE
# This image contains public code/assets only; private runtime files are separate mounts.
RUN chmod -R a+rX /app
USER bun
EXPOSE 5173
CMD ["bun", "run", "server.ts"]
