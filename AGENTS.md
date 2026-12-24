# Working in this repository

Read this before changing anything. It is for coding agents and for people new to the repo;
`README.md` explains what Kamui is, this file explains how to work on it.

## Layout

| Path | What | Runtime |
|---|---|---|
| `contracts/` | Account, verifier classes, registry (Cairo) | Scarb 2.22.0, Starknet Foundry 0.64.0 |
| `sdk/` | `@starknetfoundation/kamui-sdk`, the app side | Bun 1.4.4, TypeScript |
| `expo/` | `@starknetfoundation/kamui-expo` for React Native apps, and an example app. Own lockfile | Bun, Expo SDK 58 |
| `keychain/` | The hosted sign-in and approval pages | Bun, Playwright |
| `packages/shared/` | Code shared by the keychain and the services | Bun |
| `services/backend/` | API: sponsor, recovery, session registry | Bun, PostgreSQL, Docker |
| `services/pepper/` | The pepper service for sign-in | Bun |
| `presets/` | Reviewed session presets, one JSON per app | validated in CI |
| `docs/` | The developer docs (VitePress) and their type-checked snippets | Bun |
| `apps/demo-dapp/` | A small app that connects through the keychain | Bun |
| `infra/registry-admin/` | Operator tooling that signs registry administration with Cloud KMS | Bun |
| `infra/gcp/` | What the hosted services are configured with | |
| `skills/` | Skills for coding agents that build on Kamui | |

Bun workspaces: `bun install --frozen-lockfile` at the root installs every package except `docs/` and
`expo/`, which have their own lockfiles (`cd docs && bun install --frozen-lockfile`, and the same in `expo`). Toolchain
versions are pinned in `.prototools` and `contracts/.tool-versions`; use those, not the newest.

## Check your change the way CI does

Run the checks for every folder you touched before opening a pull request. They cover what CI runs
(`.github/workflows/`).

```sh
# Contracts
(cd contracts && scarb fmt --check && scarb build && snforge test)

# SDK
(cd sdk && bun run typecheck && bun test && bun run test:package "$TMPDIR/kamui-sdk")
(cd sdk && bun run test:bundlers "$TMPDIR/kamui-sdk")   # Vite, Next.js, SvelteKit; Node 22.17+

# Expo package and example app (bundle runs Metro for iOS and Android; the example needs the build)
(cd expo/kamui-expo && bun run typecheck && bun test && bun run build)
(cd expo/example && bun run typecheck && bun run bundle)

# Keychain (Chrome is the installed one; firefox and webkit need `playwright install`)
(cd keychain && bun run typecheck && bun run test:unit)
(cd keychain && bun scripts/prover-assets.ts && bun run test --project=chrome --retries=0)

# Backend and pepper (they also cover packages/shared), registry administrator
(cd services/backend && bun run typecheck && bun test)
(cd services/pepper && bun run typecheck && bun test)
(cd infra/registry-admin && bun run typecheck && bun test)

# Docs: the snippets type-check against sdk/src, their tests run, then the site builds
(cd docs && bun run typecheck && bun test --tsconfig-override snippets/tsconfig.json tests && bun run build)

# Any TypeScript: formatting and complexity of the changed files
bun run quality
```

Playwright: run with `--retries=0` and read the summary line (passed, failed, flaky), not only the
tail. A test that passes on retry is a failure to look at.

## Conventions

- **English** in code, comments, docs, commits and pull requests. Sentences a user reads follow
  `skills/build-on-kamui/references/vocabulary.md`.
- **No em dashes or en dashes** anywhere: code, comments, docs, commits, PR text. Use a comma, a
  colon or a new sentence. Check with `grep -rn $'—\|–' <files>` before you push.
- **Verify before you write.** A sentence in the docs or a README that says what the code does is
  checked against the code, a test or a live call first. Prefer linking the snippet the docs
  already type-check over writing a new one.
- **Third-party code** keeps its licence and is recorded in the nearest `THIRD_PARTY.md` with the
  source commit and copyright. MIT and Apache 2.0 only; nothing GPL or AGPL is linked in.
- **No Cartridge code** is read or ported, in any package.
- **Secrets** are read at execution from the environment or a file outside the repo, never
  printed, never in a fixture. `.env*` and `*.local` are ignored by git.
- **Changes stay small** and one subject per pull request. Describe what changed and how it was
  verified; the review is by a maintainer, and a reviewer's comments are answered in the thread.
- **Tests pin copy.** A changed user-facing sentence changes its test pin in the same commit.

## Where things are decided

- `docs/reference/protocol.md`: the keychain protocol; a change here needs a version decision.
- `presets/README.md`: how a preset is reviewed and reaches the keychain and the backend.
- `services/backend/README.md`: what one sponsored request can cost and how budgets work.
- `keychain/README.md`: what the keychain checks, where the device key lives, what is tested.
- `contracts/README.md`: owners, recovery, sessions and spending policies on chain.

## For agents building an app on Kamui

That is a different task from working on this repo: use `skills/build-on-kamui/SKILL.md`, or
the docs site, which serves the same material at `/llms.txt` and `/llms-full.txt`.
