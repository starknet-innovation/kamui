# Quickstart

This page gets a browser app from nothing to a sponsored session call. Framework walkthroughs: [React](/examples/react), [Svelte](/examples/svelte), [Node.js](/examples/node).

## 1. Add the SDK

`@starknetfoundation/kamui-sdk` is a built ESM package with type declarations. `starknet` is a peer dependency: your app installs it, and the SDK uses your copy. The SDK needs `starknet` 11 and is tested against 11.12.0. Its other two required peers, `@noble/curves` and `@noble/hashes`, are installed by the package manager.

::: code-group

```sh [npm]
npm install @starknetfoundation/kamui-sdk starknet@11.12.0
```

```sh [pnpm]
pnpm add @starknetfoundation/kamui-sdk starknet@11.12.0
```

```sh [bun]
bun add @starknetfoundation/kamui-sdk starknet@11.12.0
```

:::

No alias or bundler setting is needed. The package works with Vite, Next.js, SvelteKit, Bun and plain Node.js 22.12 or later (starknet.js 11's minimum); CI builds a small app with each before a release. The current release is `0.5.0`; the [changelog](https://github.com/starknet-innovation/kamui/blob/main/sdk/CHANGELOG.md) lists what each version changed.

## 2. Get sponsorship credentials

This is for Sepolia. On mainnet your app pays for its users' calls through [its own paymaster](/guide/sponsorship#paying-with-your-own-paymaster), and needs no credentials from Kamui.

On Sepolia, session calls are paid for by Kamui on behalf of **approved apps**. [Open an issue in the Kamui repository](https://github.com/starknet-innovation/kamui/issues) with your app's name, the origins it runs on and the network, and the Kamui team registers it (what registration sets and how the budget works: [Getting approved](/guide/sponsorship#getting-approved)). You can also [register the app yourself](/guide/sponsorship#registering-your-app-yourself) and ask only for the budget. You receive:

- a public **app key** (`KAMUI_APP_KEY`), and
- a private **sponsor token** (`KAMUI_SPONSOR_TOKEN`) that only your server may hold.

Add the [sponsor route](/guide/sponsorship#your-sponsor-route) to your server. Without credentials, the keychain still works (users can sign in and approve sessions), but sponsored calls are refused with `APP_AUTH_REQUIRED`.

## 3. Connect

```ts
import { beginConnect } from '@starknetfoundation/kamui-sdk';

const GAME = '0x0123…'; // your game contract on Sepolia
const STRK = '0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d';

// The session you ask for. Step 5 renews it with the same terms.
const SESSION = {
  keychainUrl: 'https://sepolia.kamui.page',
  redirectUri: `${location.origin}/`,
  appName: 'My game',
  validUntil: Math.floor(Date.now() / 1000) + 24 * 3600,
  maxCalls: 200,
  calls: [{ to: GAME, entrypoint: 'move' }, { to: STRK, entrypoint: 'transfer' }],
  limits: [{ token: STRK, maxPerCall: 10n ** 18n, maxPerWindow: 5n * 10n ** 18n, windowSeconds: 86_400 }],
};

location.assign(beginConnect(SESSION, localStorage));
```

`beginConnect` creates the session key, stores it under `kamui.*` keys in the store you pass, and returns the keychain URL. If your game is not in English, add `lang` (for example `lang: 'es'`) and the keychain shows its screens in that language when it has it ([Language](/guide/sessions#language)).

## 4. Read the answer

When the user comes back, the answer is in the URL fragment:

```ts
import { finishConnect, loadConnection } from '@starknetfoundation/kamui-sdk';

const connection = finishConnect(location.hash, localStorage) ?? loadConnection(localStorage);
history.replaceState(null, '', location.pathname); // take the answer out of the address bar
```

`finishConnect` throws `Error('keychain: denied by the user')` if the user denied the request, and `keychain: the answer is not for this request` or `keychain: an answer arrived but nothing was asked` when the answer does not match the pending request. The texts are listed in [Errors](/reference/errors#from-the-keychain).

## 5. Send a sponsored call

```ts
import { RpcProvider } from 'starknet';
import { beginExtend, sessionCall, sponsor } from '@starknetfoundation/kamui-sdk';

const provider = new RpcProvider({ nodeUrl: 'https://your-sepolia-node.example/rpc/v0_10' });

if (!connection) throw new Error('Connect a Kamui account before sending a sponsored call.');

const prepared = await sessionCall(connection, [{ contractAddress: GAME, entrypoint: 'move', calldata: ['0x1'] }], provider);
if (!prepared) {
  // The session has used all its `maxCalls`: renew it with the same terms, or connect again.
  location.assign(beginExtend(connection, SESSION, localStorage));
} else {
  const transactionHash = await sponsor('/api/kamui/sponsor', prepared.call);
  console.log('sent', transactionHash);
}
```

`sessionCall` returns `null` once the session's calls are used up ([renewing a session](/guide/sessions#renewing-a-session)). See [Errors](/reference/errors#from-the-sponsor-route) for sponsor refusal codes and retry guidance.

That is the whole loop. Next: [what a session can and cannot do](/guide/sessions).

## Requirements for your page

- **HTTPS**, or `http:` on a loopback host (`localhost`, `*.localhost`, `127.0.0.1`, `[::1]`) in development. Any other `http:` redirect is refused.
- **Send a referrer.** The keychain refuses a request unless `document.referrer` has the same origin as `redirectUri`. Do not serve `Referrer-Policy: no-referrer` (or `same-origin`) on the page that calls `location.assign`, do not add `<meta name="referrer" content="no-referrer">`, and do not open the keychain with `rel="noreferrer"`. The browser default (`strict-origin-when-cross-origin`) is fine.
- **Navigate from your page.** Open the keychain with `location.assign(url)` from a page on the same origin as `redirectUri`. A server-side `302` to the keychain works only if the original navigation already carries your origin as referrer.
- **No fragment in `redirectUri`.** The answer goes there.
