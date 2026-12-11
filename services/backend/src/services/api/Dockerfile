# Built from repository root as context:
#   docker build --platform linux/amd64 -f services/backend/src/services/api/Dockerfile -t kamui-backend:<tag> .
# Kamui: an exact version, not a floating tag. Production builds pass the digest-pinned base
# as BUN_IMAGE (images.yml does).
ARG BUN_IMAGE=oven/bun:1.4.4
FROM ${BUN_IMAGE}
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
RUN bun install --frozen-lockfile --production --filter kamui-backend --filter @starknetfoundation/kamui-sdk
COPY packages/shared/src ./packages/shared/src
COPY sdk/src ./sdk/src
COPY services/backend/deployments.env ./services/backend/deployments.env
COPY services/backend/src ./services/backend/src
# Kamui: the reviewed preset registry of the same commit. Funding-policy apps that name
# a preset are checked against it at startup (PRESET_MISSING otherwise; see presets/README.md).
COPY presets ./services/backend/presets
WORKDIR /workspace/services/backend
ENV PRESETS_DIR=/workspace/services/backend/presets
# Workspace files can be 0600; release source (never runtime secrets) must be readable by bun.
RUN chmod -R a+rX /workspace/packages/shared /workspace/sdk/src /workspace/services/backend/src /workspace/services/backend/presets \
  && chmod a+r /workspace/services/backend/package.json /workspace/services/backend/deployments.env
# Kamui: the registry database lives here; the unprivileged user must own it.
RUN mkdir -p /workspace/services/backend/data && chown bun:bun /workspace/services/backend/data
# Kamui: not root. `bun` is the image's unprivileged user.
USER bun
CMD ["bun", "run", "service:api"]
