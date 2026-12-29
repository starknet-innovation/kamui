# Expo and React Native

A phone app that connects a Kamui account once, in the phone's own browser, then signs its own calls with a session. It uses `@starknetfoundation/kamui-expo`, a version of the SDK's `KamuiWallet` for Expo.

The files on this page are the whole example. CI type-checks them, bundles them for iOS and Android, and generates both native projects. Full files: [`expo/example`](https://github.com/starknet-innovation/kamui/tree/main/expo/example).

::: warning New, and only for accounts with a passkey
- **Most new users cannot start on a phone.** Creating an account makes a proof that needs a computer, or Chrome on an Android phone that reports 8 GB of memory. Everyone else creates the account at the keychain on a computer and adds a [passkey](/guide/owners#passkeys) there; their password manager brings it to the phone. Say this in your app before the user taps Connect.
- **Not audited, and tried on one real phone only.** On a Galaxy S24 Ultra it connected through the mainnet keychain, with an account already signed in to in that phone's Chrome, came back to the app and signed a call. A call that is paid for was not tried there, and no real iPhone was. The rest ran in an Android emulator and an iPhone simulator, with a simulated passkey. See [What was tested](https://github.com/starknet-innovation/kamui/blob/main/expo/kamui-expo/README.md#what-was-tested).
:::

## What you need

- Expo SDK 58 or later, in a [development build](https://docs.expo.dev/develop/development-builds/introduction/). Expo Go cannot claim your domain.
- iOS 17.4 or later. On Android, a default browser that can verify your app, such as Chrome.
- **An https domain of your own, that runs code.** The keychain only answers over https, to the domain that asked, and shows that domain to the user. Custom schemes such as `mygame://` are refused, because any app can register them. Static hosting is not enough: the start page checks a request header.
- A [sponsor credential](/guide/sponsorship), kept on your server.

## Installation

```sh
npx expo install expo-crypto expo-secure-store expo-web-browser
npm install @starknetfoundation/kamui-expo @starknetfoundation/kamui-sdk@0.5.0 starknet@11.12.0 @noble/curves@~2.4.0 @noble/hashes@~2.4.0
```

## The app

### Configuration

The plugin ties the app to your domain on both systems: that is what makes the return address open your app and no other.

<<< @/../expo/example/app.config.ts

### The wallet

One for the whole app, outside any component.

<<< @/../expo/example/src/kamui.ts

### The screen

<<< @/../expo/example/src/App.tsx

`execute`, `renew`, `approveInKeychain`, `signTypedData`, `watch` and the errors are those of [`KamuiWallet`](/reference/sdk). A trip to the browser that fails throws a `KamuiExpoError` with a `code`: `CLOSED`, `TIMEOUT`, `ABORTED`, `UNSUPPORTED_OS`, `BROWSER_FAILED` or `BAD_OPTIONS`.

## Your domain

`kamuiAppPages` answers the four addresses the round trip needs, and returns null for the rest. It takes a `Request` and returns a `Response`, so it also fits Deno, Workers or a Next.js route handler. This server is for Bun.

<<< @/../expo/example/server/index.ts

- **Write `isAllowed` first.** It refuses everyone as it stands. Anything in the app can be read by its users, so a secret in the app proves nothing: use your own login, and a limit per player. See [Sponsorship](/guide/sponsorship#your-sponsor-route).
- Your CDN must not cache these pages or drop the `x-kamui-app` header.
- `ANDROID_CERT_SHA256` is the certificate that signs the app the user installs. With Google Play App Signing, that is Google's, shown in the Play Console, not your upload key.

## Run it

```sh
# On your domain, behind https
IOS_APP_ID=TEAMID.com.you.ping ANDROID_PACKAGE=com.you.ping ANDROID_CERT_SHA256=AB:CD:... \
KAMUI_APP_KEY=my_app_key KAMUI_SPONSOR_TOKEN=... bun run server/index.ts

# The app
export EXPO_PUBLIC_KAMUI_DOMAIN=ping.you.example EXPO_PUBLIC_RPC_URL=https://YOUR-SEPOLIA-RPC
export IOS_BUNDLE_ID=com.you.ping ANDROID_PACKAGE=com.you.ping
npx expo run:android # or: npx expo run:ios
```

## Important notes

1. **First connection on iOS.** The user sees the iOS question about signing in twice the first time, and once after that. The first round proves that the app belongs to your domain.
2. **Minimised browser on Android.** Android does not tell a minimised tab from a closed one, so `connect()` ends with `CLOSED` in both cases. If the user goes back to the tab and approves, the wallet still connects and emits `accountsChanged`: listen to it, as the screen above does.
3. **Storage.** The session key is in the iOS Keychain, or in a file encrypted by the Android Keystore. Code running in your app can read it, so keep sessions short and narrow.
4. **`disconnect()`** erases the key from the phone. The session stays on the account until it expires or the user revokes it.

The [package's README](https://github.com/starknet-innovation/kamui/blob/main/expo/kamui-expo/README.md) has the security notes and the known limits.
