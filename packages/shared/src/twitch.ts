// Twitch sign-in, shared by the services and the keychain. Its key has 2048 bits and its `aud` is
// one string, like Google's. Any account class reads its token; the registry's class must know the
// issuer (contracts/README.md). Twitch publishes one key, with the id "1".

export const TWITCH_ISS = 'https://id.twitch.tv/oauth2';
export const TWITCH_CERTS = 'https://id.twitch.tv/oauth2/keys';
