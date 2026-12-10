import { beginConnect } from '@starknetfoundation/kamui-sdk';

location.assign(
  beginConnect(
    {
      keychainUrl: 'https://sepolia.kamui.page',
      redirectUri: `${location.origin}/`,
      appName: 'My game',
      validUntil: Math.floor(Date.now() / 1000) + 24 * 3600,
      maxCalls: 500,
      // The reviewed preset presets/my-game.json: its scope and spending limits for the
      // user's network replace `calls` and `limits`, and the user sees its names.
      preset: 'my-game',
    },
    sessionStorage,
  ),
);
