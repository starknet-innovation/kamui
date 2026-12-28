# Kamui

An embedded wallet for Starknet: social login, session keys, sponsored transactions, and one keychain page shared by every app that uses it.

**Status: on Starknet mainnet since 15 December 2026 (`https://keychain.kamui.page`), and on Sepolia (`https://sepolia.kamui.page`). Nothing here is audited.** Keep only what you can afford to lose on an account. Accounts of the first mainnet class cannot change it; accounts of the current one can be [upgraded in place](docs/guide/account-classes.md#upgrades-in-place), and none is offered on mainnet today. The Sepolia keychain runs a newer class, version 2, and offers more sign-in services. Sign-in on mainnet is Google only: Apple support is in the code but not enabled, since the mainnet registry holds Google's keys and audience only. What a Kamui account trusts, and what the Foundation operates, is stated in [docs/guide/limitations.md](docs/guide/limitations.md).

Kamui is built from public standards (SNIP-5, SNIP-6, SNIP-9, SNIP-12, SNIP-41) and permissively licensed components, with no Cartridge code. [PLAN.md](PLAN.md) explains why and records the design decisions. [SPIKES.md](SPIKES.md) has the research behind them.

## How it fits together

1. An app sends the user to the **keychain** with a session request: what the session may call and how much it may spend.
2. The keychain signs the user in with Google. The **pepper service** turns that login into the account's identity, and the keychain proves the login in the browser (SNIP-36) to install the user's device key as an owner of their **account contract**.
3. Once the user approves, the account registers the app's session key. The app then signs its own calls, and the **backend** sponsors them.

## Repository layout

| Path | What it is |
|---|---|
| [contracts](contracts/README.md) | Cairo contracts: the `KamuiAccount` (social recovery, owner set, SNIP-41 sessions, SNIP-9 outside execution), the JWK registry, and the registry administrator. |
| [sdk](sdk/README.md) | TypeScript helpers on starknet.js 11: account addresses, owner keys, sessions, and sponsored calls. Published on npm as `@starknetfoundation/kamui-sdk`. |
| [expo](expo/kamui-expo/README.md) | `@starknetfoundation/kamui-expo`: Kamui sessions in Expo and React Native apps, with an [example](expo/example/README.md). Tried on one real Android phone, on no real iPhone. |
| [keychain](keychain/README.md) | The sign-in and approval page that holds the device key, with the pinned [browser prover](keychain/prover/README.md). |
| [services/backend](services/backend/README.md) | API that authenticates deployments, relays browser-made proofs, sponsors transactions, and keeps the session registry. |
| [services/pepper](services/pepper/README.md) | The pepper service behind the hosted keychain (`https://pepper.kamui.page` on mainnet): turns a Google login into the pepper that fixes an account's address. |
| [apps/demo-dapp](apps/demo-dapp/README.md) | "Ping", a demo app that connects through the keychain with a scoped session. |
| [infra/registry-admin](infra/registry-admin/README.md) | Cloud KMS registry administrator tooling (operator-run signing). |
| [infra/gcp](infra/gcp/README.md) | Contract between this repository's images/services and the GCP hosting in `starknet-innovation/kamui-offchain`. |
| [docs](docs) | Developer docs for apps that use Kamui (VitePress), published to GitHub Pages. `cd docs && bun install && bun run dev`. |
| [docs/legal](docs/legal) | Terms of use and privacy notice for the Sepolia beta. |

Each component's README covers how to run and test it. [AGENTS.md](AGENTS.md) lists the checks to run per folder before a pull request, and the conventions.

## Toolchains

| Tool | Version | Pinned in |
|---|---|---|
| Bun | 1.4.4 | [.prototools](.prototools) |
| Scarb | 2.22.0 | [contracts/.tool-versions](contracts/.tool-versions) |
| Starknet Foundry | 0.64.0 | [contracts/.tool-versions](contracts/.tool-versions) |

## Local checks

From the repository root, run the workspace type checks and Bun tests with

```sh
bun install --frozen-lockfile
bun run verify
```

Run either step separately with `bun run typecheck` or `bun run test:unit`. Type checking covers each workspace that defines a typecheck script. Tests cover the SDK, backend, pepper service, registry administrator, demo app and keychain. The SDK runs devnet tests when a devnet is reachable. Set `KAMUI_TEST_POSTGRES_URL` only for a [disposable local database](services/backend/POSTGRESQL.md).

Run the [keychain browser tests](keychain/README.md) separately. Run the contract checks from `contracts/`:

```sh
scarb fmt --check
snforge test
```

### TypeScript formatting and complexity

Run `bun run quality` before opening a PR. It checks changed `.ts` and `.tsx` files, including untracked files, against the merge base with `origin/main`. Pass a different base with `bun run quality <ref>`. This Git-based check is separate from `bun run verify`.

- New and renamed files must pass Biome formatting. Once a file is formatted on the base branch, later changes must keep it formatted. Adopt legacy files individually with `bun run format path/to/file.ts`, ideally in a formatting-only PR.
- Functions have a cognitive complexity limit of 20. Existing functions above 20 may retain or reduce their score. The check compares scores by file and function name, grouping duplicate names and anonymous callbacks by descending score. Renaming a function or moving it to another file starts it at the standard limit.

The root manifest pins Biome. Run `bun test scripts/quality.test.ts` when upgrading it because the comparison reads Biome’s JSON diagnostics.

## CI

| Workflow | Runs on | What it checks |
|---|---|---|
| [quality](.github/workflows/quality.yml) | PRs touching TypeScript, Biome, the root manifest or lockfile | Checks formatting and cognitive complexity against the PR base |
| [unit-tests](.github/workflows/unit-tests.yml) | PRs touching the SDK, services, shared package, registry admin, contracts, presets, agent skills or workspace manifests; on `main`, called by images before it pushes | Type checks and tests for the SDK, backend (including PostgreSQL), pepper service and registry administrator |
| [contracts](.github/workflows/contracts.yml) | PRs and pushes to `main` touching `contracts/` | `scarb fmt --check`, `scarb build` and `snforge test` |
| [keychain-tests](.github/workflows/keychain-tests.yml) | PRs touching the keychain, SDK, shared package or workspace manifests; on `main`, called by images before it pushes | Type checks, unit tests and Chromium browser tests |
| [sdk-package](.github/workflows/sdk-package.yml) | PRs touching the SDK, presets, shared package or workspace manifests, plus `sdk-v*` tags | Type-checks, tests and builds the SDK, checks the packed tarball in a scratch project, builds a Vite, a Next.js and a SvelteKit app with it, and publishes to npm on approved release tags |
| [images](.github/workflows/images.yml) | PRs touching the keychain, SDK, shared package, services, presets or workspace manifests; pushes to `main` | Container builds; on `main`, runs unit-tests and keychain-tests on the commit and, only if they pass, pushes `keychain`, `backend`, `rotator` and `pepper` to Google Artifact Registry as `ci-<12-char sha>` for the GCP deploy pipeline |
| [expo-package](.github/workflows/expo-package.yml) | PRs touching `expo/` | Typechecks, tests and builds the Expo package, bundles the example app for iOS and Android, and generates its native projects |
| [docs](.github/workflows/docs.yml) | PRs touching `docs/` or `sdk/src/`; pushes to `main` | Type-checks the docs' code snippets against the SDK, runs the docs tests, builds the site, and deploys it to GitHub Pages from `main` |

## Contributing and security

[CONTRIBUTING.md](CONTRIBUTING.md) says how to propose a change. Report a vulnerability privately, as [SECURITY.md](SECURITY.md) describes, never in a public issue.

## Licence

[MIT](LICENSE). Third-party code keeps its own licence: see `THIRD_PARTY.md` in [contracts](contracts/THIRD_PARTY.md), [services/backend](services/backend/THIRD_PARTY.md) and [services/pepper](services/pepper/THIRD_PARTY.md), and the [browser prover's notices](keychain/prover/THIRD_PARTY_NOTICES.md).
