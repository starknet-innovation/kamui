# Changelog

## 0.1.3 (2027-01-01)

- Accepts `@starknetfoundation/kamui-sdk` 0.6 as well. With it, `send: 'app'` in `session` lets your app pay for the session's approval through its own paymaster, and `pass` takes a sign-up pass. No code changes.

## 0.1.2 (2026-12-29)

- Android: the return page says that Kamui has finished and to tap to go back to the app. It said "Almost done", which reads as "wait".
- README: take the certificate fingerprint for `assetlinks.json` from the APK you built.

## 0.1.1 (2026-12-28)

- Accepts `@starknetfoundation/kamui-sdk` 0.5 as well as 0.4. SDK 0.5.0 fixes calls paid by an app's own paymaster. No code changes.

## 0.1.0 (2026-12-25)

First version, for Expo SDK 58 and `@starknetfoundation/kamui-sdk` 0.4.

- `KamuiExpoWallet`: the SDK's `KamuiWallet` for a phone. The keychain opens in the system browser, and the session is kept in secure storage.
- `kamuiAppPages`, from `@starknetfoundation/kamui-expo/server`: the pages and files the app serves on its own https domain.
- A config plugin that ties the app to that domain.

Not audited, and not tried on a real phone. An account must already have a passkey that is on the phone: creating an account still needs a computer.
