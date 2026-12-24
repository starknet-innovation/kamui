# Contributing

Thank you for helping with Kamui. This page says how to propose a change. [AGENTS.md](AGENTS.md) has the repository layout, the commands to run and the conventions, for people as well as coding agents.

Found a vulnerability? Do not open an issue or a pull request: follow [SECURITY.md](SECURITY.md).

## Before you start

- **A bug or a small fix:** open a pull request, or an [issue](https://github.com/starknet-innovation/kamui/issues) if you do not have a fix.
- **A larger change**, or one to the contracts, the [keychain protocol](docs/reference/protocol.md) or what a user approves: open an issue first, so the approach is agreed before you write it.
- **A preset for your app:** follow [presets/README.md](presets/README.md).
- **Building an app on Kamui** needs no change here: start with the [developer docs](https://starknet-innovation.github.io/kamui/).

## Set up

Install the versions pinned in [.prototools](.prototools) (Bun) and [contracts/.tool-versions](contracts/.tool-versions) (Scarb and Starknet Foundry), then:

```sh
bun install --frozen-lockfile
bun run verify    # type checks and Bun tests of the workspaces
```

`docs/` and `expo/` have their own lockfiles. AGENTS.md lists the checks for each folder.

## Pull requests

- One subject per pull request, kept small, from a branch or fork of the current `main`.
- Run the checks for every folder you touched, as listed in [AGENTS.md](AGENTS.md#check-your-change-the-way-ci-does). Changed behaviour comes with a test.
- Say what changed, why, what you tested and what you did not.
- Update the docs or README that describe what you changed.
- Test on a local devnet or on Sepolia, never with other people's accounts or funds.
- Never commit secrets, keys, tokens or personal data, in fixtures included.
- Record third-party code in the nearest `THIRD_PARTY.md`. MIT and Apache 2.0 only.
- Follow the [conventions](AGENTS.md#conventions): English, and no em or en dashes.

On a pull request from a fork, a maintainer may have to approve the checks before they run. A maintainer reviews every change and decides on the merge.

Pull requests written with AI tools are welcome. You answer for the content: read it, run the checks yourself and say which parts you could not verify.

## Licence

Kamui is [MIT licensed](LICENSE), and contributions are accepted under the same licence. Third-party code keeps its own.
