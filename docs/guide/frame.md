# Frame mode

Frame mode runs the keychain in an iframe over your page. Nothing is reloaded and no window opens: your page posts the request into the frame, the keychain shows it over your page, and the answer comes back as a promise. It is the mode for apps that cannot afford a reload and whose users are on browsers that block popups, such as in-app browsers.

It is opt-in, and it does not fall back to anything: when the frame does not answer, you get a `KeychainFrameError`.

<<< @/snippets/frame/connect.ts

## What you have to do

1. **Call `prepareFrame(keychainUrl)` at page load**, so that the keychain is already loaded, hidden, when the user clicks. Without it the first request mounts the frame and waits for it to load (up to `readyTimeoutMs`, 20 seconds).
2. **Call `connectWithFrame` / `executeWithFrame` / `signMessageWithFrame`** when you need the user. No user action is required, as none is for an iframe; one request runs at a time, the next waits for it.
3. **Keep `redirectUri` on your page's origin.** It is not navigated to in frame mode; it names your app on the approval screen, and the keychain checks that it is the origin embedding it.

`KamuiWallet` has the same thing behind `mode: 'frame'`: `connect()`, `renew()` and `approveInKeychain()` then settle instead of leaving the page, and `resume()` prepares the frame. See [the wallet interface](/reference/sdk#wallet-interface).

## How it works

```
 your page                                    iframe, hidden until needed
 prepareFrame() ── <iframe src=…> ─────────▶  keychain /frame?app=<your origin>
      ◀──── postMessage { frame-ready } ──────┘
 connectWithFrame() ─ postMessage ──────────▶  the request, as it would travel in the URL
      │               { frame-request }        sign-in if needed, then the approval, shown over your page
      ◀──── postMessage { frame-result } ─────┘  the frame is hidden again
```

The frame's address names your origin, and the keychain serves that page with `Content-Security-Policy: frame-ancestors <your origin>`: the browser lets no other page embed it. Every other keychain page keeps `frame-ancestors 'none'`. Inside the frame, the keychain takes a request only from its parent window, only when the browser says the message came from that origin, and only when the request's `redirectUri` is on it; it posts the answer to the parent addressed to that origin alone. Your page, in turn, accepts an answer only from the frame it mounted, from the keychain's origin, and only for the id of its pending request.

The pending request, with the session's private key, stays in your page's memory, as in popup mode. The connection is stored when it arrives.

## Signing in inside the frame

A browser gives a third-party iframe storage of its own, so the keychain in your frame does not see the device key the user made when they visited Kamui as a page. When no key is there, the frame shows a sign-in with three ways in, and no Google or Apple button: issuers do not allow their pages inside frames.

- **A passkey.** Passkeys are not partitioned: a passkey the user added to their account signs them in here directly, and signs for the account from then on. This is the way that works everywhere, and the one to steer users to.
- **The browser's own Kamui key.** Where the browser has the Storage Access API, the keychain asks it for access to the storage of its own pages. The browser asks the user, then: Chromium hands the frame the keychain's IndexedDB, and the device key is used in place; Safari grants cookies only, so the frame finds no key and says so.
- **A new window.** Signing in with Google or Apple, and recovering with a guardian, happen in Kamui's own window. The user comes back to the frame afterwards; on a browser that partitions without storage access, the frame still has no key, and the passkey is the way in.

Once signed in, the keychain in the frame stays signed in for as long as the frame does; `prepareFrame` keeps one frame per keychain per page.

## Clickjacking

A page that embeds the keychain could cover the frame, show the user something else, and lead a click onto the approval button. The frame is served only to the one origin its address names, so only your app can do this to its own users; the keychain still guards the consent buttons while framed:

- a consent button does nothing for 600 ms after it appears, and until the whole button is in view;
- it stays disabled while the frame is smaller than 320 by 400 pixels, with a line telling the user to make room;
- where the browser can tell (`IntersectionObserver` with `trackVisibility`, Chromium), it stays disabled while the button is covered, transparent or otherwise not actually visible, and says so.

The frame is mounted full-viewport, above everything (`z-index` at the maximum), with a translucent backdrop drawn by the keychain, so the request reads as a dialog over your page.

## When it does not answer

`connectWithFrame`, `executeWithFrame` and `signMessageWithFrame` reject with the keychain's reason (`keychain: denied by the user`, …) when there is an answer, and with a `KeychainFrameError` when there is none. Its `code` is one of:

| `code` | Meaning |
|---|---|
| `unavailable` | The frame did not load, or the keychain in it never said it was ready (within `readyTimeoutMs`) |
| `timeout` | No answer within `timeoutMs` (default 10 minutes) |
| `aborted` | You aborted the `signal` you passed; the frame is hidden and the keychain puts the request away |

A `redirectUri` on another origin than your page is refused before anything is posted, with a plain `Error`.

## Limits

- **Tested in Chrome only**, with a fake issuer. Playwright's Chrome runs without storage partitioning, so the partitioned sign-in paths are exercised on a device that has forgotten its key, not on a partitioned one. Firefox, Safari, mobile browsers and the real Google sign-in have not been exercised in frame mode.
- **Safari gives no key.** Its Storage Access API grants cookies, not IndexedDB, so a Safari user signs in to the frame with a passkey or not at all.
- **Google and Apple sign-in happen in a new window**, never in the frame.
- **One request at a time per frame.** A second request waits for the first to end.
- **A frame that reloads forgets its request.** The app's promise then settles on the timeout or on a cancel; ask again.
- **The pending request lives in memory.** If your page reloads mid-request, it is gone, as in popup mode.
- **Development over http** works only on loopback names (`localhost`, `*.localhost`, `127.0.0.1`, `[::1]`); everything else needs https.
