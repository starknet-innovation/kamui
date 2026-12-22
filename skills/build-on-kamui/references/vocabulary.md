# The words Kamui shows users

The keychain uses these names on every screen. An app that uses the same ones reads as one
product to the user; an app that says "authenticator" where the keychain says "passkey" makes
the user wonder whether they are the same thing.

| The idea | Shown as | Not as |
|---|---|---|
| The key this browser keeps for the account | this device's key | device key, local key, private key |
| A WebAuthn credential | passkey | authenticator, credential, WebAuthn |
| What an app holds to act for the user | session | session key, token, grant |
| The app that asked | this site, or the app's name | the dapp, the client, the origin |
| The chain | Starknet mainnet, Starknet Sepolia | the network, L2, chain id |
| Who pays the fee | paid by Kamui, paid by <app name> | sponsored, gasless, paymaster |
| The delay before a change to the guardian set or threshold takes effect | waiting period. Adding a guardian or changing the threshold takes 48 hours. Removing a guardian takes 24 hours. | timelock, delay, cooldown |
| Getting an account back without its keys | recovery | account recovery flow, social recovery |
| A trusted account that can approve a recovery | guardian | recoverer, signer |
| A key, passkey or wallet that controls the account | owner | signer, key, authority |

Rules for a sentence a user reads:

- Say what happened, then what to do, in one or two sentences. "Your session ended because you
  added a passkey. Connect again to keep playing."
- Name the cause the user caused. "ended because you signed out on another device" beats "was
  revoked".
- Never show a felt, a selector, calldata, a nonce, a class hash, an HTTP status or a code in
  `SCREAMING_CASE`. The raw text may sit under a collapsed "Details" for support.
- Durations in the user's units. "in 2 days", "about a minute", not a Unix timestamp.
- Amounts with the token's symbol and decimals from its contract, next to the address when the
  token is not STRK; a token can call itself anything.
- No exclamation marks, no "oops", no blame on the user.
- English on the keychain today. If your app is in another language, translate the idea, not the
  word: "this device's key" is "la clave de este dispositivo", not "device key".
