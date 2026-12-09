# Status and limitations

Kamui is a **development preview**. Read this page before you plan a launch on it.

## Status

| | |
|---|---|
| Network | Starknet **Sepolia only**. No mainnet deployment. |
| Audit | **None**. Contracts, keychain, SDK and services are unaudited. Do not hold real funds. |
| Sign-in | **Google only**. Apple is implemented but not set up or tested live. |
| Hosted keychain | `https://sepolia.kamui.page` (beta). |
| API stability | Protocol version 1. Breaking changes are possible before a stable release. |

## Known limitations

### Integration

- **The SDK is not published to npm.** Vendor `sdk/` from the repository, see [Quickstart](/guide/quickstart#_1-add-the-sdk).
- **Wallet connectors are partial.** There is a wallet-standard wallet for [Starknet Start](/examples/starknet-start) (`KamuiStandardWallet`) and a get-starknet 4 wallet object (`KamuiWallet`), both limited to what a session can do: no declare, no deploy, one chain, and messages signed with the session key rather than an owner key. Your app lists the wallet itself (`extraWallets`); Kamui is not announced through wallet-standard discovery. It is tested against `@starknetfoundation/starknet-start-react` 2.0.3 with mocked redirects, not yet against the hosted keychain. There is no connector for `@starknet-react/core`: its version 5 needs `starknet` 8.
- **Redirects by default.** Your page reloads on every connect and one-off approval unless you opt in to [popup mode](/guide/popup), which has been tested in Chromium only and has [limits of its own](/guide/popup#limits). There is no iframe mode.
- **One-off approvals fail on hosted Sepolia.** The keychain's `/execute` page posts the user's transaction to the sponsor endpoint without app credentials, and the hosted backend refuses it with `APP_AUTH_REQUIRED`.
- **Message signing is not on hosted Sepolia yet.** `sessionSignTypedData` works against any deployed account. The keychain's `/sign` page (`beginSignMessage`) is in the code but only reaches the hosted keychain with its next release.
- **No native SDKs** and no mobile support. See [Native](/native/overview).
- **No headless mode.** Every session needs a person to approve it in the keychain. There are no app-managed owner keys. A bot or server gets its session through one browser approval and a localhost round trip, see [Node.js](/examples/node). Kamui will not add a headless mode: a person approves every session.
- **No session presets.** Every connect request carries its full scope: contracts, functions and spending limits. An app cannot refer to a reviewed set of policies by name. See [Sessions](/guide/sessions#what-you-ask-for). Presets are planned.

### Sponsorship

- **Approval is manual.** Ask the Kamui team for an app key and token. There is no dashboard, usage view or self-serve rotation.
- **Every sponsored call needs your server**, because the credential cannot be in the browser.

### Users

- **First sign-in on a device needs desktop Chromium.** The login proof is made in the browser and needs memory64 and several GB of memory. Firefox, Safari and mobile browsers cannot complete it today; there is no server fallback. Returning users on a device that already owns the account need no proof.
- **The first sign-in takes tens of seconds** while the proof runs.
- **Adding a device ends every session.** Your app is told by [`watchSession`](/guide/sessions#being-told-when-it-ends) (reason `owners-changed`), or sees `isConnectionAlive` turn false, and must ask again.
- **Safari may clear the keychain's storage** after seven days of Safari use without visiting it. The user then signs in as on a new device.
- **Referrer settings.** Browsers or extensions that strip referrers make the keychain refuse every request.
- **Kamui keeps no token list.** Approval screens show the symbol and decimals a token's contract gives, next to its address. Only STRK is built in. A token can give itself any name, so the address is what identifies it.
