# Kamui ping, for phones

One screen: connect an account that has a passkey on the phone, then ping a test contract on Sepolia through a session. The app is in `src/`, what runs on its domain in `server/`. See the [package](../kamui-expo/README.md) for what a phone can and cannot do.

You need an https domain (a tunnel with a fixed name will do), an Apple team or an Android signing key, and a sponsor credential. `server/index.ts` refuses every sponsored call until you write `isAllowed`.

```sh
cd expo && bun install && (cd kamui-expo && bun run build) && cd example

# On the domain
IOS_APP_ID=TEAMID.com.you.ping ANDROID_PACKAGE=com.you.ping ANDROID_CERT_SHA256=AB:CD:... \
KAMUI_APP_KEY=... KAMUI_SPONSOR_TOKEN=... bun run server

# The app, as a development build (Expo Go cannot claim a domain)
export EXPO_PUBLIC_KAMUI_DOMAIN=ping.you.example EXPO_PUBLIC_RPC_URL=https://YOUR-SEPOLIA-RPC
export IOS_BUNDLE_ID=com.you.ping ANDROID_PACKAGE=com.you.ping
bun run ios # or: bun run android
```

**The Android fingerprint.** Take it from the APK you built: `apksigner verify --print-certs app-debug.apk` prints it as "certificate SHA-256 digest", in lower case and without colons; write it as `AB:CD:...`. `expo prebuild` makes the project a debug keystore of its own (`android/app/debug.keystore`), so the fingerprint of `~/.android/debug.keystore` is the wrong one. With a wrong fingerprint the first connect fails, and only Chrome's log says why.

The development build loads its JavaScript over USB through `adb reverse tcp:8081 tcp:8081`. Run it again each time the phone reconnects.
