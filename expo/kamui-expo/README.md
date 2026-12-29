# Kamui for Expo

`@starknetfoundation/kamui-expo` lets an Expo or React Native app use a Kamui session: the user approves it once in the keychain, in the phone's own browser, and the app then signs its calls itself.

**Not audited, and tried on one real Android phone, never on a real iPhone; the rest ran in an Android emulator and an iPhone simulator. Read [Security](#security) first.** See [What was tested](#what-was-tested).

## What a user can do on a phone today

| | |
|---|---|
| Connect an account that has a passkey on this phone | Yes, no login proof is needed |
| Make calls inside the session, without a prompt | Yes |
| Renew the session, approve one transaction, sign a message | Yes, each opens the keychain |
| Create an account | **On most phones, no.** The first sign-in makes a proof that needs a computer, or Chrome on an Android phone that reports 8 GB of memory. Not tried from inside an app |
| Add this phone to an account with Google | **On most phones, no**, for the same reason |

So most new users start on a computer: they create the account at the keychain and add a passkey there. The passkey reaches the phone if their password manager syncs it (iCloud Keychain, Google Password Manager). An account that has no passkey, and no key in that phone's browser, cannot connect from the phone. Say this in your app before the user taps Connect. On other phones, creating an account waits for a prover they can run.

## Requirements

- Expo SDK 58 or later (`expo-web-browser` 58.1), and a development build: Expo Go cannot claim your domain.
- iOS 17.4 or later. On Android, a default browser with Custom Tabs that can verify your app, such as Chrome.
- An https domain of your own. The keychain shows it to the user as the name of your app.

## Set up

**1. The app.** Install `expo-crypto`, `expo-secure-store`, `expo-web-browser`, `@starknetfoundation/kamui-sdk`, `starknet@11.12.0`, `@noble/curves@~2.4.0` and `@noble/hashes@~2.4.0`, and add the plugin to your app config:

```json
{ "plugins": ["expo-secure-store", ["@starknetfoundation/kamui-expo", { "domain": "mygame.example" }]] }
```

**2. Your domain.** `kamuiAppPages` answers four addresses and returns null for the rest. It is a function from a `Request` to a `Response`, for Bun, Deno, Workers or a Next.js route handler:

```ts
import { kamuiAppPages } from '@starknetfoundation/kamui-expo/server';

const pages = kamuiAppPages({
  keychainUrl: 'https://sepolia.kamui.page',
  appName: 'My game',
  ios: { appId: 'TEAMID.example.mygame' },
  android: { packageName: 'example.mygame', sha256CertFingerprints: ['AB:CD:…'] },
});
```

| Address | What it is |
|---|---|
| `/kamui/start/…` | Sends the app's request on to the keychain, which only takes requests from a page |
| `/kamui/return` | Where the keychain sends the answer. The app takes it over |
| `/.well-known/apple-app-site-association`, `/.well-known/assetlinks.json` | Tie the app to the domain. If you already serve these, serve yours first and merge in `appleAppSiteAssociation()` and `assetLinks()` |

These must be served by code, not as static files: the start page checks a request header. Do not let a CDN cache them or drop `x-kamui-app`.

**The Android fingerprint.** Take it from the APK you built: `apksigner verify --print-certs app-debug.apk` prints it as "certificate SHA-256 digest", in lower case and without colons; write it as `AB:CD:...`. `expo prebuild` makes the project a debug keystore of its own (`android/app/debug.keystore`), so the fingerprint of `~/.android/debug.keystore` is the wrong one. With a wrong fingerprint the first connect fails, and only Chrome's log says why.

**3. The wallet.** One per app, outside any component:

```ts
import { KamuiExpoWallet } from '@starknetfoundation/kamui-expo';

export const wallet = new KamuiExpoWallet({
  domain: 'mygame.example',
  provider,
  sponsor: 'https://mygame.example/api/kamui/sponsor',
  session: () => ({ validUntil: Math.floor(Date.now() / 1000) + 86_400, maxCalls: 200, calls: [{ to: GAME, entrypoint: 'ping' }] }),
});

await wallet.resume();  // at startup: the stored session, if it is still alive
await wallet.connect(); // from a button: opens the keychain, resolves when the user is back
await wallet.execute({ contractAddress: GAME, entrypoint: 'ping', calldata: [] });
```

It is the SDK's `KamuiWallet`, so `renew`, `approveInKeychain`, `signTypedData`, `watch`, `disconnect` and their errors are the same. `signMessage` is added. Failures of the trip itself are a `KamuiExpoError` with a `code`: `CLOSED`, `TIMEOUT`, `ABORTED`, `UNSUPPORTED_OS`, `BROWSER_FAILED`, `BAD_OPTIONS`.

The sponsor credential stays on your server. Anything in an app can be read by its users. [`expo/example`](../example) is a complete app and server.

## Security

**The way in.** The start page lends your domain's name to a request. If it did so for anyone, a link could ask your users, in your name, to approve a session key that somebody else holds. So it only serves requests that carry a header, which a link on a web page or in a message cannot do:

- On Android the browser sends the header only after it has checked, through `assetlinks.json`, that the app belongs to the domain.
- On iOS any installed app can add a header, so the header must hold a proof. The first time, the start page does not open the keychain. It sets a random cookie in the browser and sends the same value to the return address, which iOS hands to the app tied to the domain and to no other. The app stores it and makes its request again with it. An app that is not yours never receives the value, and a value obtained on another phone does not match this browser's cookie. The user sees the iOS question twice that first time, and once after that, until the browser loses the cookie. There is nothing for you to set up.

This does not protect against code on your own domain that reads the return address, a phone whose system is compromised, or an app that draws its own imitation of the keychain.

**The way back.** The answer holds the account's address, or for the other requests a transaction hash, a signature or a signed transaction. It never holds a key. It returns through https only, not a custom scheme, which any app could register. On iOS only the browser session your app opened can deliver it, and any other link to the return address opens in the browser. On Android a verified App Link does, and the fallback button on the return page names your package. The app accepts one answer, at the exact address, carrying the random id of the request it is waiting for: any other link is never taken as the answer. On Android such a link still closes the keychain and ends the wait with `CLOSED`; the user then connects again.

**The session key** is made on the phone and written to secure storage only once the user has approved. That is the iOS Keychain, or a file encrypted by the Android Keystore. On iOS it is readable only while the phone is unlocked. It is not moved to another phone by a backup; on Android that is the work of the `expo-secure-store` plugin, or of your own backup rules if you have some. It is not protected by hardware against code running in your app, so keep sessions short and narrow. iOS can keep it after the app is deleted; it stops working when the session ends. `disconnect()` overwrites it, but the session stays on the account until it expires or the user revokes it.

## Limits

- If Android stops your app while the browser is open, the answer is lost and the user connects again. The session they approved has no key any more, and expires.
- On Android, Chrome may show the return page with a "Tap to go back" link instead of switching to the app: it opens apps only after a recent tap.
- On Android the keychain opens on top of your app, in the same task. Opening the app from its launcher icon closes the keychain and ends the call with `CLOSED`; coming back through Recents does not.
- On Android, minimising the keychain's tab to its small window also ends the call with `CLOSED`, because Android does not tell a minimised tab from a closed one. The tab lives on. If the user restores it and approves after `connect` or `renew`, the wallet connects all the same and emits `accountsChanged`: listen to it, as the example does. The wait ends with your next request to the keychain, with `disconnect()`, or after `timeoutMs`. If the user approves in the old tab while the tab of a newer request is open, the old answer is ignored, but the new request ends with `CLOSED` too: the user connects once more. A session approved after that has no key in the app, and lasts until it expires or the user revokes it. A transaction or signature approved that late is not reported to the app, so check the chain before you ask for the same transaction again.
- A browser that strips the header, the referrer or, on iOS, the cookie makes every request fail. There is no fallback that skips the check.

## What was tested

- In the tests: the wallet, storage, pages and plugin, with the real SDK and stand-ins for the phone's own modules.
- In Chromium, set to look like a phone: start page, the real keychain page, a passkey sign-in with no proof, approval and return, against a fake chain (`keychain/tests/expo-app.spec.ts`).
- By hand: the example bundles for iOS and Android with Metro, `expo prebuild` writes the expected native settings, and connecting and signing give the same bytes in Hermes 0.13 as in Node.
- In an Android 16 emulator with Chrome 133 and 159: a release build of the example, against the real keychain page and a fake chain, with a simulated passkey and the return link marked as verified by hand. Connecting, session calls and resuming after a restart worked. Chrome sent the header after reading `assetlinks.json`. Forged return links, the start page opened from a plain link, and another app sending the header itself were all refused. With a wrong certificate in `assetlinks.json`, `connect()` failed with `BROWSER_FAILED`. Leaving the keychain and coming back through Recents, then approving, worked. Each case was run a few times at most.
- In an iPhone simulator with iOS 27.0: a debug build, against the same keychain page and fake chain, with a simulated passkey. First connect (3 of 3 from an erased phone), session calls, renewing, approving a transaction, and resuming after a restart worked. Forged return links opened in Safari and did not disturb a waiting `connect()`. The start page opened from a plain link was refused.
- A malicious app in the same simulator never reached the keychain nor received the proof: without a proof, with a random one, with one from another phone, in a private session, and with 66 attempts to add the cookie or pass for Android. iOS refused those headers or dropped them. The real app still connected afterwards. Most cases were run once. The test host was local, so the app used Apple's developer mode for associated domains, which this package's plugin does not set.
- In the Android emulator with that same version: connecting, and the malicious app refused, both also with Chrome set to desktop sites.
- A minimised tab, in the same emulator with a release build and Chrome 133, 3 times each: approving after restoring it, for connecting and for renewing, connected the wallet; connecting again and approving in the new tab worked, and a late approval in the old one changed nothing in the app.
- A release build in the iPhone simulator with iOS 27.0: first connect, session calls, resuming after a restart, renewing, closing the keychain, disconnecting and connecting again worked, once or twice each.
- On a Galaxy S24 Ultra (Android 17, Chrome 159), 27 and 28 December 2026: a debug build of the example from this repository, against the hosted mainnet keychain, with an account already signed in to in that phone's Chrome. Android and Chrome checked the app's certificate against `assetlinks.json`. Approving a session worked twice, each time returning to the app after a tap on the return page. A session call reached the keychain's `/sponsor`, which refused it with `APP_AUTH_REQUIRED`, since no app is paid for on mainnet. The certificate has to be the one that signed the APK: the project signs debug builds with `android/app/debug.keystore`, not `~/.android/debug.keystore`. With the wrong one, the keychain refused the request.
- **Not tested:** a real iPhone; a call that is paid for, on a real phone; iOS before 27; Apple's own check of the associated domain; browsers other than Chrome on Android; synced passkeys inside the browser session; signing speed on a phone.
