# Ping, a Kamui demo app

A small app that connects through the Kamui keychain. It asks for a session limited to `ping()` on one test contract, naming the reviewed preset `presets/ping-demo.json` so the keychain shows the scope by name, then pings with sponsored calls, and shows that a call outside the session is refused. Development only.

```sh
# with the keychain (prover assets installed), the backend api and the pepper service running locally
bun install
bun run server.ts      # http://localhost:5175
```

It uses the app-side helpers in `../../sdk/src/keychain.ts`. The session key is kept in the tab's `sessionStorage`, which is fine for a demo. The target is a `Target` test contract on Sepolia; set `TARGET` to use another. The preset only covers the default target at `http://localhost:5175`, so with another `TARGET`, another `PORT` or another host name the app asks for its own scope and the keychain shows it as unverified.

## Approved-app sponsorship in the lean deployment

Set the public `SPONSOR_APP_KEY` on the app server; it overrides browser-selected app identifiers on `/api/sponsor` and is required when a server token is configured. The app server may load a privately configured `SPONSOR_SERVER_TOKEN_FILE` (absolute private file) or `SPONSOR_SERVER_TOKEN`, never both, and send it only on `/api/sponsor` as `x-kamui-sponsor-token`. It is never included in public config or browser JS, and browser-supplied tokens are ignored. Register the corresponding public app key and credential hash in the reviewed backend funding policy. The server must decide which users/requests may use its budget; this example adds no end-user authentication. Do not give the public keychain a credential to inject into arbitrary requests. See [funding controls](../../services/backend/FUNDING.md).
