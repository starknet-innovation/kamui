// The two addresses on the app's own domain, shared by the app, its config plugin and its server.
// app.plugin.cjs repeats RETURN_PATH: test/plugin.test.ts compares them.

/** Followed by `/connect`, `/execute` or `/sign`: sends the browser on to the keychain. */
export const START_PATH = '/kamui/start';
/** Where the keychain sends the user back. The app takes this address over. */
export const RETURN_PATH = '/kamui/return';
/**
 * The header the app sends with the first request. A link on a web page or in a message cannot
 * carry one, which is how the start page tells the app from a link made by someone else.
 */
export const APP_HEADER = 'x-kamui-app';
