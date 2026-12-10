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

- **The SDK is not released on npm yet.** It builds as a package, and until the first release you install it from a file you build, see [Quickstart](/guide/quickstart#_1-add-the-sdk).
- **Wallet connectors are limited to a session.** There is a wallet-standard wallet for [Starknet Start](/examples/starknet-start) (`KamuiStandardWallet`) and a get-starknet 4 wallet object (`KamuiWallet`), both limited to one chain and session transactions. Both return `UNSUPPORTED` for standard `wallet_signTypedData` requests. Apps can explicitly call `KamuiWallet.signTypedData` for session authentication or open the keychain for an owner signature. Both can be announced for discovery (`registerKamuiStandardWallet`, `injectKamuiWallet`), so pickers list Kamui; a picker expects `connect` to return, which it does in popup and frame mode only. They are tested against `@starknetfoundation/starknet-start-react` 2.0.3 and get-starknet 4's scan with mocked redirects, not yet against the hosted keychain. There is no connector class for `@starknet-react/core` 5 (it needs `starknet` 8); its `injected({ id: 'kamui' })` reads the injected wallet object.
- **Redirects by default.** Your page reloads on every connect and one-off approval unless you opt in to [popup mode](/guide/popup) or [frame mode](/guide/frame), both tested in Chromium only, each with [limits](/guide/popup#limits) [of its own](/guide/frame#limits). In a frame, a user without a passkey needs the browser to grant storage access, or signs in in a new window.
- **One-off approvals fail on hosted Sepolia.** The keychain's `/execute` page posts the user's transaction to the sponsor endpoint without app credentials, and the hosted backend refuses it with `APP_AUTH_REQUIRED`.
- **Session message verification requires the newer account class.** An existing Kamui account cannot change its class. Earlier deployments retain their original SRC-6 behavior even when an app updates the SDK. Use the dedicated session-message verifier on accounts deployed with the new class.
- **A Starknet wallet can own an account only as a single signer.** A wallet with a guardian or a second signer returns two signatures, and the verifier needs exactly one from the registered key; see [Owners](/guide/owners#starknet-wallets-as-owners).
- **An Ethereum wallet owns an account through `personal_sign`.** The typed data kind exists, but MetaMask refuses a domain `chainId` that is not the EVM chain it is connected to, and the Starknet chain id never is. The wallet shows a hex hash, not what it means; see [Owners](/guide/owners#ethereum-wallets-as-owners).
- **Solana wallets have a verifier class and no client signer yet.** The `ED25519` payload carries proof hints that take a dedicated library to compute in the browser; the SDK does not include it.
- **A kind beyond the first three takes 48 hours to enter an account.** The account proposes the verifier class and executes it after the timelock; until then `verifierClass(kind)` is `0` and `add_owner_of_kind` for that kind fails.
- **Guardian approvals are not combined across devices.** The keychain's recovery works when the guardians present in one browser reach the threshold on their own; a threshold that needs guardians on several devices has no flow yet. The device that starts a recovery must keep its browser storage for the seven days, since the new key lives only there. See [Guardians](/guide/guardians).
- **No native SDKs** and no mobile support. See [Native](/native/overview).

### Sponsorship

- **Approval is manual.** Ask the Kamui team for an app key and token. There is no dashboard, usage view or self-serve rotation.
- **A budget without a preset pays for any call the account accepts.** Naming a [preset](/guide/presets) in the app's funding entry limits the budget to the preset's sponsored methods; it is optional today and recommended on mainnet. The on-chain predicate a preset method could name (a contract that says whether a call is worth sponsoring) is not implemented.
- **Every sponsored call needs your server**, because the credential cannot be in the browser.

### Users

- **First sign-in on a device needs desktop Chromium.** The login proof is made in the browser and needs memory64 and several GB of memory. Firefox, Safari and mobile browsers cannot complete it today; there is no server fallback. Returning users on a device that already owns the account need no proof.
- **The first sign-in takes tens of seconds** while the proof runs.
- **Adding or removing an owner ends every session**, whether it is a device key, a passkey or a Starknet wallet. Your app is told by [`watchSession`](/guide/sessions#being-told-when-it-ends) (reason `owners-changed`), or sees `isConnectionAlive` turn false, and must ask again.
- **Passkey flows are not on hosted Sepolia yet.** Adding a passkey, replacing the device key with one and signing in with one are in the code (tested in Chrome, Firefox and WebKit) and reach the hosted keychain with its next release. Signing in with a passkey needs a resident, user-verified passkey; one made without those is refused.
- **Safari may clear the keychain's storage** after seven days of Safari use without visiting it. The user then signs in as on a new device.
- **Referrer settings.** Browsers or extensions that strip referrers make the keychain refuse every request.
- **Kamui keeps no token list.** Approval screens show the symbol and decimals a token's contract gives, next to its address. Only STRK is built in. A token can give itself any name, so the address is what identifies it.
