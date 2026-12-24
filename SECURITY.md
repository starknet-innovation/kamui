# Security

## Report a vulnerability

Report it privately through GitHub: [open a private report](https://github.com/starknet-innovation/kamui/security/advisories/new) (the repository's **Security** tab, then **Report a vulnerability**). Only the maintainers and you can read it.

Please do not open a public issue, pull request or discussion about it, and do not test it on accounts or services that are not yours.

It helps to say:

- what an attacker can do, and what they need first (a site the user visits, an owner key, control of a service);
- which part is affected: contracts, keychain, SDK, Expo package, backend or pepper service;
- the network (mainnet or Sepolia), the commit or npm version, and the account class if it matters;
- the steps to reproduce it, on a local devnet or on Sepolia where possible.

Never put a private key, a sign-in token, a recovery file or anyone's personal data in a report.

This repository offers no bug bounty and promises no response time.

A bug with no security effect goes in a [normal issue](https://github.com/starknet-innovation/kamui/issues).

## What has been reviewed

**Kamui has had no outside audit.** The contracts have been reviewed with AI tools only. That is not a substitute for an independent audit, and neither are the tests. This covers the contracts, the keychain, the SDK, the Expo package and the services.

Kamui runs on Starknet **mainnet** (`https://keychain.kamui.page`) and on Starknet **Sepolia** (`https://sepolia.kamui.page`). On mainnet, real funds are at risk. An account deployed there today cannot change its class, so a flaw in the account contract cannot be fixed for an existing account. Keep only what you can afford to lose on one.

## Versions

Fixes go to `main`, and from there to the hosted keychain and services and to the next SDK release on npm. Older SDK versions and commits get no separate fixes. A fix in the account contract reaches only accounts created with the new class.

## Known limits

Read these before reporting. They are properties of the design, stated so that users can decide:

- [What a Kamui account trusts](docs/guide/limitations.md#what-a-kamui-account-trusts): the Google account behind the sign-in, the key registry and the pepper service, and what guardians and spending limits do not cover.
- [Signers and guardians](contracts/docs/security/signers-and-guardians.md): the security notes for account owners.
- [What the keychain checks](keychain/README.md), and [what the pepper service can and cannot do](services/pepper/README.md).

A way around one of the protections described there is a vulnerability: please report it.
