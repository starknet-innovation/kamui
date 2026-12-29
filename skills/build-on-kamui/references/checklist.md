# Before you say the integration works

Run each row against a local keychain or the hosted Sepolia keychain, with the app on
`http://localhost`. Each row is something that has broken in a real integration.

| Try | Expect |
|---|---|
| Open the app, connect, approve the session, come back | The address bar holds no fragment; the app shows the account and that it is connected |
| Reload the page | The connection is loaded from the store; no second trip to the keychain |
| Deny the request on the keychain | `finishConnect` throws; the app shows a sentence, not the thrown text, and the old connection (if any) still works |
| Send a call inside the session | A transaction hash comes back and the chain shows the call from the account |
| Send a call outside the scope | The account refuses it; the app explains the session does not cover it and offers the keychain (`beginExecute`) |
| If the app uses NFTs or `transfer_from`: do that action without a reviewed preset | The session request does not list the call, and the app asks for it with `beginExecute` |
| Use all `maxCalls` | `sessionCall` returns `null`; the app renews with `beginExtend` instead of failing |
| Revoke the session from the keychain's account page | `watchSession` fires within about one block plus the poll interval; the app disables session actions and offers to reconnect, with the reason in words |
| Renew in one tab while another sees `replaced` before the redirect returns | The pending approval survives. After the redirect, both tabs use the renewed connection |
| Add a passkey to the account from the keychain | Same as a revocation, reason `owners-changed` |
| Wrong sponsor token on the server | `APP_AUTH_REQUIRED`; the server logs it, the user sees "the app cannot pay right now", never the code |
| Time out the sponsor route on purpose, then retry | The app checks the chain (`isConnectionAlive`, the next nonce) before sending the same work again |
| Serve the page with `Referrer-Policy: no-referrer` | The keychain refuses the request; put the policy back to the browser default |
| Open the app on a phone | Connect works; the first-ever sign-in is offered only in Chrome on an Android phone that reports 8 GB of memory; on other phones the keychain offers a passkey and says to use a computer |
| Dark and light system themes, 390 px wide and 1024 px wide | The connect state, the error sentences and the session chip are readable in all four |

If the app also holds the sponsor credential in a Node process (a bot or a game server), add:

| Try | Expect |
|---|---|
| Run the script twice | The second run reuses the stored session without a browser trip |
| Delete the store file | The script asks for a new approval and nothing else breaks |
| Store file permissions | Owner-only; the file holds the session's private key |
