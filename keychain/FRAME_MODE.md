# Frame mode: what it adds, and what it must not give away

Frame mode lets an app embed the keychain in an iframe over its page (`/frame?app=<origin>`), post a request into it and get the answer back by `postMessage`, instead of navigating to the keychain and back. SDK side in `../sdk/src/frame.ts`, keychain side in `src/frame.ts`, `src/main.ts` (`takeFrameRequest`), `src/login.ts` (`showFrameSignIn`), `src/approval.ts` (`consent`), `server.ts` and `server-config.ts` (`frameAncestor`). This note is for its review: what the keychain used to rely on that a frame takes away, and what stands in its place.

## What the redirect design relied on

1. **No page could frame the keychain.** Every page was served with `frame-ancestors 'none'`, so the keychain's UI could not be covered, resized or overlaid by anyone, and the device key in the keychain's IndexedDB could only be used by a top-level visit to the keychain.
2. **The asking origin was the browser's referrer**, and the answer was delivered by navigating to `redirectUri`, so the asking origin and the receiving origin were the same by construction.
3. **The user saw the keychain's address bar.**

## What a frame changes, and the answer to each

### Who may embed, and who is asking

- The frame page is served only for `/frame?app=<origin>` where `app` passes `frameAncestor`: a bare origin (`new URL(app).origin === app`, not `null`), https, or http on a loopback name (`localhost`, `*.localhost`, `127.0.0.1`, `[::1]`). Anything else is a 400. The response carries `frame-ancestors <that origin>` and the rest of the keychain's CSP unchanged. Every other page keeps `frame-ancestors 'none'`.
- Inside the frame, `enterFrameMode` refuses to run when the page is not framed, is framed more than one level deep (`window.parent !== window.top`), or when `location.ancestorOrigins` (where the browser has it) does not read exactly `[app]`. The server's CSP enforces the same in browsers without `ancestorOrigins`.
- A request is taken only when `event.source === window.parent` and `event.origin === app`. The parsed request's `redirectUri` must be on `app` as well (`parseXRequest(fragment, origin)` is the same check the redirect path applies to the referrer); otherwise the request is answered with a refusal and nothing is drawn. So the asking origin, the receiving origin and the origin the user is shown are the same, as before.
- The answer is posted with `targetOrigin = app`, and `postFrameResult` throws if the request's redirect origin is not `app`. Nothing is ever posted to `*`.
- On the app side, the SDK accepts an answer only from the window of the frame it mounted (`owns(event.source)`), from the keychain's origin, and only for the id of its pending request. A page can hold one frame per keychain; requests queue.

### The device key

- A third-party frame gets partitioned storage in every current browser, so the frame does not see the key the user made on the keychain's own pages, and nothing embedded can use that key without one of the explicit steps below. This is the property that made framing dangerous before, and it is kept: the frame does not get the key for free.
- **Passkey:** the frame signs in with a passkey the user already added to the account. The `allow` attribute delegates `publickey-credentials-get` and `-create` to the frame; WebAuthn's client data then carries `crossOrigin: true`, which `checkClientData` accepts only when the keychain says it is framed (`framed` flag through `passkeyOwnerSigner`), and refuses everywhere else. The relying party id stays the keychain's host, so the passkey remains bound to the keychain, never to the app.
- **Storage Access API:** on the user's click, the frame calls `document.requestStorageAccess({ indexedDB: true })`. The browser asks the user; Chromium returns a handle whose IndexedDB the vault then reads (`useIndexedDb`). The grant is per embedding site and per user decision; the keychain cannot take it silently. Safari grants cookies only, so the vault stays empty there and the user is told. If the plain `requestStorageAccess()` form is all the browser knows, it is called and the vault keeps using the frame's own storage.
- **New window:** the Google and Apple sign-ins, and guardian recovery, never run in the frame (issuers refuse framing anyway); the frame offers `window.open(keychain, '_blank', 'noopener')`.
- The vault's encryption, the non-exportable wrapping key and the CSP on scripts and styles are unchanged in the frame.

### Clickjacking

The frame is served only to the one origin its address names, so only the app can overlay the keychain, and only to its own users; but a malicious or compromised app page could still cover the frame and lead a click onto Approve. `guardConsent` holds every consent button (Approve on sessions and transactions, Sign on messages) while framed:

- disabled for `CONSENT_DELAY_MS` (600 ms) after it appears, and again for the whole delay each time it comes back: the delay starts over whenever every other check below comes to hold, so a page that hides, moves off-screen, shrinks or covers the frame and then puts it back under the cursor still meets the full delay;
- disabled until the whole button is in the viewport (`IntersectionObserver`, thresholds 0, 0.5, 1), with a line asking the user to scroll when part of it shows;
- disabled until the whole request card is in the viewport: the page's `main`, which holds the request's origin, calls, amounts and limits together with the button. Framed, the card has a height of at most the window's and scrolls inside, so it can always be wholly in view in a frame of the minimum size; when the app moves or clips the frame so that part of the card is outside the top-level viewport, the consent is held with a line saying the whole request is not in view;
- disabled while the frame is under `MIN_FRAME_WIDTH` x `MIN_FRAME_HEIGHT` (320 x 400), with a line asking for room;
- where the browser implements `IntersectionObserver` v2 (`trackVisibility`, Chromium), disabled while `isVisible` is false for the button or for the card: something covers any part of either (the app cannot paint its own text over the origin, the calls or the amounts while leaving Approve clear), or either has a transform or filter, or is translucent. A held button is styled by colour, not by opacity, because opacity itself makes `isVisible` false. A covered card holds the consent with a line saying so.

`button()` in `src/ui.ts` keeps a held button disabled through its own enable/disable cycle (`data-consent`). Embedded approval requires positive visibility for both the button and the request card. On browsers without `trackVisibility`, the user can deny the request and retry through the app's popup or redirect flow.

### The frame's own page state

- A request does not survive a reload of the frame: `/frame` clears the stored request on load, and the app's promise ends on its timeout or cancel.
- `frame-cancel` from the parent, for the pending request's id, puts the request away and clears the view, unless the request is committed (below), and the keychain replies `frame-cancelled` for that id. A cancel for another id changes nothing and is also answered `frame-cancelled`: nothing is pending under it.
- A request is *committed* once the user approved it and the keychain is about to hand its transaction to the relayer (`send` in `src/request.ts`; session and transaction approvals; a signed message sends nothing and is never committed). The check that the request was not withdrawn and the commitment happen in one step, and the keychain posts `frame-committed` for the id right then, and again with the `transactionHash` once the relayer returns it. A cancel for a committed request does not withdraw it: the keychain replies `frame-committed` and answers the request when the work ends, with the real result, or with a failure if the work failed after the cancel (or had already failed and was not being retried). So a withdrawn, uncommitted request still draws, sends and answers nothing; a committed one is always answered; and each answer carries only its own request's data.
- On the app side, an abort or a timeout hides the frame, posts the cancel and waits for the reply: `frame-cancelled` rejects with `aborted` or `timeout`; `frame-committed` makes the SDK wait (up to `outcomeTimeoutMs`, 3 minutes by default) for the answer and settle with it, so the app learns that the transaction went through instead of retrying and sending it twice. A committed request that gets no answer in time, or whose answer is a failure, rejects with `outcome-unknown`, carrying `transactionHash` when the keychain had one: the transaction may be on chain. A keychain that never replies to the cancel is taken as having withdrawn the request after `cancelReplyTimeoutMs` (3 s).
- `KamuiWallet.renew()` in frame mode, on `outcome-unknown`, reads the session from the account: if it holds the renewal's deadline, the renewed connection is stored and returned; if not yet, the wallet remembers the renewal, and a `replaced` its watch sees later is checked against it on chain and carried on with, not taken for the session's end.
- An unreadable request is answered with a refusal for its id (when the fragment carries one) and draws nothing: a page that posts junk cannot make the hidden frame show anything.
- A second request while one is pending is refused with `the keychain is busy with another request`, so the app cannot replace a request under the user's eyes.

## Not changed

The request and answer formats, every refusal in `parseConnectRequest`, `parseExecuteRequest` and `parseSignMessageRequest`, the account's checks, the sponsor path and the session registry are the same as in redirect mode. The keychain's SRI, the prover assets and the `/api` proxy rules are untouched.

## Known gaps

- Chrome only, with Playwright's Chrome, which runs without storage partitioning (`ThirdPartyStoragePartitioning` is disabled by Playwright and cannot be re-enabled from the test). The partitioned sign-in paths were exercised on a device that had forgotten its key. Firefox, Safari and mobile browsers were not run.
- `isVisible` is advisory and Chromium-only; the other guards are timing and geometry, which a determined overlay page can still work around with patience (a 600 ms wait) if the user is willing to click where told.
- The frame is full-viewport and modal only by its `z-index`; the app's page can remove or restyle the iframe element it owns. That is the app harming its own users, and no different from the app not using Kamui.
