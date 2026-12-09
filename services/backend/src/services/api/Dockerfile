# Built from backend/ as context:  docker compose build api
# Kamui: an exact version, not a floating tag. Production builds pass the digest-pinned base
# as BUN_IMAGE (images.yml and release.py do).
ARG BUN_IMAGE=oven/bun:1.4.4
FROM ${BUN_IMAGE}
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production
COPY deployments.env ./
COPY src ./src
# Workspace files can be0600; release source (never runtime secrets) must be readable by bun.
RUN chmod -R a+rX /app/src && chmod a+r /app/package.json /app/deployments.env
# Kamui: the registry database lives here; the unprivileged user must own it.
RUN mkdir -p /app/data && chown bun:bun /app/data
# Kamui: not root. `bun` is the image's unprivileged user.
USER bun
CMD ["bun", "run", "service:api"]
