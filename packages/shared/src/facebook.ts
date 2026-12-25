// Facebook sign-in, shared by the services and the keychain. Its keys have 2048 bits and its `aud`
// is one string, like Google's. Two things differ, and need an account class that knows them
// (contracts/README.md): the token writes `iss` with escaped slashes, and it lives 90 days.

export const FACEBOOK_ISS = 'https://www.facebook.com';
/** Facebook's signing keys, exactly as its discovery document names them, final slash included. */
export const FACEBOOK_CERTS = 'https://www.facebook.com/.well-known/oauth/openid/jwks/';
