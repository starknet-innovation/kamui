#!/bin/bash
# Runs the keychain's browser tests inside Playwright's Linux image, for a machine whose own
# browser builds no longer match the pinned Playwright (macOS 14 has a frozen WebKit that
# Playwright 1.65 cannot drive). The repository is copied into the container, dependencies are
# installed from the lockfiles, and nothing on the host is touched.
#
#   scripts/playwright-linux.sh webkit                      the whole suite in WebKit
#   scripts/playwright-linux.sh firefox tests/passkey.spec.ts
set -euo pipefail
PROJECT="${1:-webkit}"
shift || true
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
VERSION="$(node -e "console.log(require('$ROOT/keychain/node_modules/@playwright/test/package.json').version)")"
docker run --rm -v "$ROOT:/src:ro" -e PROJECT="$PROJECT" -e SPEC="${*:-}" "mcr.microsoft.com/playwright:v$VERSION-noble" bash -c '
set -euo pipefail
mkdir -p /work && cd /src && tar --exclude=node_modules --exclude=target --exclude=.git -cf - sdk keychain | tar -xf - -C /work
npm install -g bun@1.4.5 >/dev/null 2>&1
export PATH="$(npm prefix -g)/bin:$PATH"
cd /work/sdk && bun install --frozen-lockfile >/dev/null
cd /work/keychain && bun install --frozen-lockfile >/dev/null
bun scripts/prover-assets.ts >/dev/null 2>&1 || echo "prover assets: not fetched, the tests use a prover test double"
echo "bun $(bun --version), node $(node --version), playwright $(npx playwright --version)"
npx playwright test --project="$PROJECT" $SPEC
'
