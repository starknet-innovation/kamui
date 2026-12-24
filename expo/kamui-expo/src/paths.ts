// The two addresses on the app's own domain, shared by the app, its config plugin and its server.
// app.plugin.cjs repeats RETURN_PATH: test/plugin.test.ts compares them.

/** Followed by `/connect`, `/execute` or `/sign`: sends the browser on to the keychain. */
export const START_PATH = '/kamui/start';
/** Where the keychain sends the user back. The app takes this address over. */
export const RETURN_PATH = '/kamui/return';
/**
 * The header the app sends with the first request. A link on a web page or in a message cannot
 * carry one, which is how the start page tells the app from a link made by someone else. On iOS,
 * where any app can add it, it holds the proof from the return address.
 */
export const APP_HEADER = 'x-kamui-app';
/**
 * iOS: `<return address>#kamui-app=<proof>`. Only the app tied to the domain is handed that
 * address, and the proof works only in the browser that holds the cookie of the same value.
 */
export const PROOF_FRAGMENT = '#kamui-app=';
export const PROOF = /^[0-9a-f]{64}$/;
