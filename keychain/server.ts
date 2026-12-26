import { createHash } from 'node:crypto';
import { brotliCompressSync, brotliDecompressSync, constants } from 'node:zlib';
// Local server for the keychain. Development only.
//
//   bun run server.ts        http://localhost:5173
//
// It bundles src/main.ts for the browser, serves the page with a strict content security
// policy, hands it public settings, and proxies /api to the backend (which sends no CORS
// headers), passing on the client's address and the page's app key if it sent one. Settings come from the backend's local files:
//   services/backend/.env.local       RPC_URL, AUTHORIZED_GOOGLE_RECOVERY_CLIENT_ID,
//                                     AUTHORIZED_APPLE_RECOVERY_CLIENT_ID (optional)
// DISCORD_CLIENT_ID, FACEBOOK_CLIENT_ID and TWITCH_CLIENT_ID (environment only, optional) offer
// Discord, Facebook and Twitch.
//   services/backend/deployments.env  <CHAIN>_KAMUI_ACCOUNT_CLASS_HASH, <CHAIN>_REGISTRY_ADDRESS
// CHAIN_ID (SN_SEPOLIA by default, or SN_MAIN) picks the chain; see chainProfile in server-config.ts.
// KEYCHAIN_PROVER picks the pinned prover release (server-config.ts); unset is v1.1.2.
// KEYCHAIN_HSTS=true adds Strict-Transport-Security to every response (hstsHeader in server-config.ts);
// set it wherever the public origin is https only. Every response, 404s included, carries the same
// security headers.
import { keychainOrigin, apiProxyAllowed, sponsorTokenPosts, publicHttpsUrl, forwardedFor, hstsHeader, callbackHeaders, isolationHeaders, trustProxySetting, chainProfile, rpcChainCheck, PROVERS, proverSetting, chunked, encoded, type Asset, keychainLocales } from './server-config';
import { DISCORD_CERTS, DISCORD_ISS } from '@kamui/shared/discord';
import { classUpgrades, mainnetIssuerRefusal } from '@kamui/shared/class-registry';
import { loadTheme, pickTheme, TOKENS_PATH } from './theme-config';

const ROOT = `${import.meta.dir}/..`;
const production = process.env.NODE_ENV === 'production';

async function envFile(path: string): Promise<Record<string, string>> {
  const text = await Bun.file(path).text().catch(() => '');
  const out: Record<string, string> = {};
  for (const line of text.split('\n')) {
    const match = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
    if (match) out[match[1]!] = match[2]!;
  }
  return out;
}

const secrets = production ? {} : await envFile(`${ROOT}/services/backend/.env.local`);
const deployments = production ? {} : await envFile(`${ROOT}/services/backend/deployments.env`);
const need = (value: string | undefined, name: string) => {
  if (!value) throw new Error(`${name} is not set`);
  return value;
};

// The reviewed session presets (presets/README.md). Bundled with the keychain: a folder read
// once at startup and served to the page in /config.json, never fetched from anywhere else.
// PRESETS_DIR points elsewhere for a deployment that mounts its own copy, or for the tests.
async function readPresets(dir: string): Promise<Record<string, unknown>> {
  const { readdir } = await import('node:fs/promises');
  const names = await readdir(dir).catch(() => [] as string[]);
  const files: Record<string, unknown> = {};
  for (const name of names.sort()) {
    if (!name.endsWith('.json') || name === 'schema.json') continue;
    files[name.slice(0, -5)] = await Bun.file(`${dir}/${name}`).json();
  }
  return files;
}
const presetsDir = process.env.PRESETS_DIR ?? ((await Bun.file(`${import.meta.dir}/presets/README.md`).exists()) ? `${import.meta.dir}/presets` : `${ROOT}/presets`);
const presets = await readPresets(presetsDir);
if (production && Object.keys(presets).length === 0) console.warn(`no presets found in ${presetsDir}`);

const PORT = Number(process.env.PORT ?? 5173);
const trustProxy = trustProxySetting(process.env.KEYCHAIN_TRUST_PROXY, production);
const hsts = hstsHeader(process.env.KEYCHAIN_HSTS);
const API = process.env.API_URL ?? 'http://localhost:3000';
if (production && (!process.env.KEYCHAIN_PUBLIC_ORIGIN || !process.env.API_URL)) throw new Error('KEYCHAIN_PRODUCTION_CONFIG_REQUIRED');
const { origin, redirectUri } = keychainOrigin({ port: PORT, publicOrigin: process.env.KEYCHAIN_PUBLIC_ORIGIN });
const chain = chainProfile(process.env, deployments, production);
if (chain.ignored.length) console.warn(`${chain.chain}: browser proving needs a class marked production in class-registry.ts, which pins its registry and PROVER_EXECUTOR_ADDRESS; ignoring ${chain.ignored.join(', ')}`);
if (!chain.browserProving) console.warn(`${chain.chain}: browser proving is off; Google and Apple sign-in are not offered`);
// Issue #44: a sign-in that makes the login proof, shows how long it took and stops before
// anything is sent (src/measure.ts). Sepolia only, and off unless set.
const measureProof = process.env.KAMUI_MEASURE_PROOF === '1';
if (measureProof && (chain.chain !== 'SN_SEPOLIA' || !chain.browserProving)) throw new Error('KAMUI_MEASURE_PROOF is for Sepolia with browser proving only');
if (measureProof) console.warn(`${chain.chain}: measure-only sign-in is offered (KAMUI_MEASURE_PROOF=1)`);
// Issue #44, step 3: a measuring sign-in may, when its user ticks a box first, keep the execution
// (the PIE) and the proof in the page and offer each as a file, so a native prover can be run on
// the very input the browser proved. The PIE holds the login token and the pepper, so this needs
// the measuring setting, and so Sepolia.
const exportPie = process.env.KAMUI_EXPORT_PIE === '1';
if (exportPie && !measureProof) throw new Error('KAMUI_EXPORT_PIE needs KAMUI_MEASURE_PROOF=1');
if (exportPie) console.warn(`${chain.chain}: a measuring sign-in can keep the PIE and the proof for its user to save (KAMUI_EXPORT_PIE=1)`);
// The circuit whose proofs this network accepts now; see PROVERS in server-config.ts.
const prover = proverSetting(process.env.KEYCHAIN_PROVER);
const PROVER_ASSETS = PROVERS[prover].assets;
const appleClientId = process.env.APPLE_CLIENT_ID ?? secrets.AUTHORIZED_APPLE_RECOVERY_CLIENT_ID ?? '';
// Off unless set: the class and its registry must know Discord's 4096-bit keys.
const discordClientId = process.env.DISCORD_CLIENT_ID ?? '';
// Off unless set: the class must read Facebook's `iss` and the registry must hold its keys.
const facebookClientId = process.env.FACEBOOK_CLIENT_ID ?? '';
// Off unless set: the registry must know the issuer and hold its key.
const twitchClientId = process.env.TWITCH_CLIENT_ID ?? '';
// On mainnet the class's registry must hold the issuer's keys (class-registry.ts `issuers`): an
// Apple button on a Google-only class would start sign-ins that can never prove.
if (chain.chain === 'SN_MAIN' && chain.browserProving) {
  const setting = mainnetIssuerRefusal(chain.classHash, { AUTHORIZED_APPLE_RECOVERY_CLIENT_ID: appleClientId, AUTHORIZED_DISCORD_RECOVERY_CLIENT_ID: discordClientId, AUTHORIZED_FACEBOOK_RECOVERY_CLIENT_ID: facebookClientId, AUTHORIZED_TWITCH_RECOVERY_CLIENT_ID: twitchClientId });
  if (setting) throw new Error(`CLASS_ISSUER_UNAVAILABLE ${setting}`);
}
// Public values only. The environment wins over the backend's files, which is how the browser
// tests point the keychain at their own fakes.
const config = {
  chain: chain.chain,
  // False on a chain without a pinned proving profile: the page then offers no Google or Apple
  // sign-in, and says why.
  browserProving: chain.browserProving,
  measureProof,
  exportPie,
  prover,
  proverReady: false,
  proverExecutor: chain.proverExecutor,
  jwkRegistry: chain.jwkRegistry,
  // Only browser proving uses it, so a chain without proving does not require it.
  googleClientId: chain.browserProving
    ? need(process.env.GOOGLE_CLIENT_ID ?? secrets.AUTHORIZED_GOOGLE_RECOVERY_CLIENT_ID, 'AUTHORIZED_GOOGLE_RECOVERY_CLIENT_ID')
    : process.env.GOOGLE_CLIENT_ID ?? secrets.AUTHORIZED_GOOGLE_RECOVERY_CLIENT_ID ?? '',
  // Optional. Without it the page does not offer "Continue with Apple".
  appleClientId,
  // The same for "Continue with Discord", "Continue with Facebook" and "Continue with Twitch".
  discordClientId,
  facebookClientId,
  twitchClientId,
  // The keychain never reads a credential-bearing backend RPC URL from its secret file.
  rpcUrl: need((production ? publicHttpsUrl(process.env.PUBLIC_RPC_URL, 'PUBLIC_RPC_URL') : process.env.PUBLIC_RPC_URL ?? process.env.RPC_URL) ?? chain.defaultRpcUrl, 'PUBLIC_RPC_URL'),
  // Optional second public node, used only when the first cannot serve a request.
  rpcFallbackUrl: production
    ? (process.env.PUBLIC_RPC_FALLBACK_URL ? publicHttpsUrl(process.env.PUBLIC_RPC_FALLBACK_URL, 'PUBLIC_RPC_FALLBACK_URL') : '')
    : process.env.PUBLIC_RPC_FALLBACK_URL ?? '',
  // Pinned upstream state acquisition deliberately supports only this public endpoint.
  proverRpcUrl: chain.proverRpcUrl,
  classHash: need(chain.classHash, 'KAMUI_ACCOUNT_CLASS_HASH'),
  // Accounts of these classes still sign in and manage themselves here, and can move their funds
  // to the current class (src/migration.ts); none is created.
  legacyClasses: chain.legacyClasses,
  sweepTokens: chain.sweepTokens,
  // The languages the page speaks, so an app can tell whether its `lang` will be honoured. The
  // page reads the same list from <html data-locales> (below) before it fetches this file.
  locales: keychainLocales(process.env.KAMUI_UNREVIEWED_LOCALES),
  // The collections src/nfts.ts shows. The API pays to send from the ones in its own list.
  nftCollections: chain.nftCollections,
  // The upgrades src/upgrades.ts offers, from the class table.
  upgrades: classUpgrades(chain.chain),
  pepperUrl: production ? publicHttpsUrl(process.env.PEPPER_URL, 'PEPPER_URL') : process.env.PEPPER_URL ?? 'http://localhost:8787',
  apiUrl: '/api',
  redirectUri,
  // How often the page asks the chain whether a transaction has landed. starknet.js waits 5 s
  // before its first look by default, which is felt on every approval.
  pollMs: Number(process.env.POLL_MS ?? 2000),
  // Raw files; the page checks them with the SDK's rules (sdk/src/presets.ts).
  presets,
};

// In production, confirm in the background that every RPC the page may use (PUBLIC_RPC_URL and,
// if set, PUBLIC_RPC_FALLBACK_URL, which the page switches to when the first fails) is on
// CHAIN_ID, as the API does for its own node. The keychain starts and serves at once, retries
// while a node is unreachable (a deployment whose egress cannot reach the public nodes never
// confirms, and must keep serving: the browser, not the server, talks to them), and stops if
// either node is on another chain (a Sepolia keychain against a mainnet node, or the other way
// round, would show accounts and classes from the wrong network).
if (production) void (async () => {
  const urls = ([['PUBLIC_RPC_URL', config.rpcUrl], ['PUBLIC_RPC_FALLBACK_URL', config.rpcFallbackUrl]] as const).filter(([, url]) => url);
  const pending = new Set<string>(urls.map(([name]) => name));
  while (true) {
    for (const [name, url] of urls) {
      if (!pending.has(name)) continue;
      const result = await rpcChainCheck(url, chain.chain);
      if (result === 'match') pending.delete(name);
      if (result === 'mismatch') {
        console.error(JSON.stringify({ ts: new Date().toISOString(), level: 'error', event: 'wrong_chain', detail: `CHAIN_ID is ${chain.chain} but ${name} is on another chain` }));
        process.exit(1);
      }
    }
    if (pending.size === 0) return;
    await Bun.sleep(15_000);
  }
})();

const proverFiles = new Map<string, Asset>();
/** The compressed copy of a pinned file (scripts/compress-assets.ts), if it unpacks to exactly that file. */
async function compressedCopy(path: string, raw: Uint8Array): Promise<Uint8Array | undefined> {
  const br = Bun.file(path);
  if (!raw.length || !(await br.exists())) return undefined;
  const bytes = await br.bytes();
  if (!brotliDecompressSync(bytes, { maxOutputLength: raw.length }).equals(raw)) throw new Error('COMPRESSED_PROVER_ASSET_CHANGED');
  return bytes;
}
// Validate every byte of the complete pinned runtime before exposing it. Missing binaries fail
// only proving requests, so an existing owner can still use the wallet. Without browser proving
// the assets are never served, so neither the manifest nor any asset is read (no ~100 MB held,
// and a missing manifest does not block startup). Only the chosen release is read and served.
let proverReady = chain.browserProving;
if (chain.browserProving) {
  const proverDir = `${import.meta.dir}/${PROVERS[prover].dir}`;
  const manifest = await Bun.file(`${proverDir}/manifest.json`).json();
  for (const [path, pin] of Object.entries(manifest.files) as [string, { bytes: number; sha256: string }][]) {
    const file = Bun.file(`${proverDir}/${path}`);
    const data = await file.arrayBuffer().catch(() => new ArrayBuffer(0));
    if (data.byteLength !== pin.bytes || createHash('sha256').update(new Uint8Array(data)).digest('hex') !== pin.sha256) proverReady = false;
    const raw = new Uint8Array(data);
    proverFiles.set(`${PROVER_ASSETS}${path}`, { raw, br: await compressedCopy(`${proverDir}/${path}.br`, raw) });
  }
}
config.proverReady = proverReady;
if (production && chain.browserProving && !proverReady) throw new Error('PINNED_PROVER_ASSETS_REQUIRED');
/** A public file and its compressed copy, made once at start. */
const compressed = (raw: Uint8Array): Asset => ({ raw, br: brotliCompressSync(raw, { params: { [constants.BROTLI_PARAM_QUALITY]: 5 } }) });
/** A browser script of this keychain: built with the image in production, on startup otherwise. */
async function browserScript(name: string): Promise<Asset> {
  if (production) return compressed(await Bun.file(`${import.meta.dir}/dist/${name}.js`).bytes());
  const build = await Bun.build({ entrypoints: [`${import.meta.dir}/src/${name}.ts`], target: 'browser' });
  if (!build.success) throw new Error('KEYCHAIN_BUILD_FAILED');
  return compressed(new Uint8Array(await build.outputs[0]!.arrayBuffer()));
}
// The page's script, and the Worker for the execution step of the login proof.
const scripts = new Map([['/main.js', await browserScript('main')], ['/execution-worker.js', await browserScript('execution-worker')]]);
// The theme (theme/README.md): KAMUI_THEME_DIR is a folder with tokens.css and fonts/*.woff2,
// by default the one bundled with the keychain; KAMUI_THEME picks one of the names that
// tokens.css offers (auto, the default, follows the device). The fonts served are exactly the
// woff2 files in that folder (an allow-list, no listing).
const themeDir = process.env.KAMUI_THEME_DIR ?? `${import.meta.dir}/theme`;
const { tokens, themes: themeChoices, fonts } = await loadTheme(themeDir);
const theme = pickTheme(process.env.KAMUI_THEME, themeChoices);
if (process.env.KAMUI_THEME && theme !== process.env.KAMUI_THEME) console.warn(`KAMUI_THEME=${process.env.KAMUI_THEME} is not a theme in ${themeDir}/tokens.css (${themeChoices.join(', ')}); using auto`);
const page = (await Bun.file(`${import.meta.dir}/index.html`).text())
  .replace('data-theme="auto"', `data-theme="${theme}"`)
  .replace('<html lang="en"', `<html lang="en" data-locales="${config.locales.join(' ')}"`);
const style = await Bun.file(`${import.meta.dir}/style.css`).text();

// Only this origin's own script and style run. The page may talk to itself, the RPC and the
// pepper service, and nothing may put it in a frame.
const csp = [
  "default-src 'none'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "worker-src 'self'",
  "style-src 'self'",
  "font-src 'self'",
  `connect-src 'self' data: ${discordClientId ? `${DISCORD_ISS}/api/oauth2/token ${DISCORD_CERTS} ` : ''}${[...new Set([config.rpcUrl, config.rpcFallbackUrl, chain.proverRpcUrl, chain.proverRpcFallbackUrl].filter(Boolean).map(url => new URL(url).origin))].join(' ')} ${new URL(config.pepperUrl).origin}`,
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ');
const security: Record<string, string> = {
  'content-security-policy': csp,
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'cache-control': 'no-store',
  ...(hsts ? { 'strict-transport-security': hsts } : {}),
  ...isolationHeaders(prover),
};
const respond = (body: string | Uint8Array<ArrayBuffer>, type: string, more: Record<string, string> = {}) => new Response(body, { headers: { 'content-type': type, ...security, ...more } });
/** Every answer carries the security headers, an unknown path included: a 404 is a page of this origin too. */
const notFound = () => new Response('not found', { status: 404, headers: security });

/**
 * Headers for a proxied /api request: the client's address in X-Forwarded-For (see
 * trustProxySetting), so the backend can rate-limit per client and not per proxy, and the app
 * key if the page sent one.
 */
function proxyHeaders(request: Request, clientAddress: string | undefined): Record<string, string> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  const forwarded = forwardedFor(request.headers.get('x-forwarded-for'), clientAddress, trustProxy);
  if (forwarded) headers['x-forwarded-for'] = forwarded;
  const appKey = request.headers.get('x-kamui-app-key');
  if (appKey) headers['x-kamui-app-key'] = appKey;
  // Approved app servers may pass their own credential through their own routes.
  // Never load/inject a wallet credential or forward it to unrelated API routes.
  if (request.method === 'POST' && sponsorTokenPosts.has(new URL(request.url).pathname.slice('/api'.length))) {
    const sponsorToken = request.headers.get('x-kamui-sponsor-token');
    if (sponsorToken) headers['x-kamui-sponsor-token'] = sponsorToken;
  }
  return headers;
}

Bun.serve({
  port: PORT,
  hostname: process.env.HOST ?? (production ? '127.0.0.1' : '0.0.0.0'),
  maxRequestBodySize: 1_000_000,
  idleTimeout: 255, // a proof takes tens of seconds
  async fetch(request, server) {
    const url = new URL(request.url);
    if (url.pathname === '/live' && request.method === 'GET') return respond('{"ok":true}', 'application/json');
    if (url.pathname.startsWith(PROVER_ASSETS)) {
      if (!proverReady) return new Response('Pinned prover assets unavailable', { status: 503, headers: security });
      // Exact manifest allow-list; no path traversal or directory listing.
      const file = proverFiles.get(url.pathname);
      if (!file || request.method !== 'GET') return notFound();
      // Streamed in 1 MiB chunks without a Content-Length: Cloud Run refuses a fixed-length
      // response over 32 MiB, and the sequencer prover is ~77 MB. The bytes are the hash-checked
      // ones loaded above.
      const { bytes, headers } = encoded(file, request.headers);
      return new Response(chunked(bytes), { headers: { ...security, ...headers, 'content-type': url.pathname.endsWith('.wasm') ? 'application/wasm' : /\.(mjs|js)$/.test(url.pathname) ? 'text/javascript' : 'text/plain; charset=utf-8', 'cache-control': 'public, max-age=31536000, immutable' } });
    }
    const script = scripts.get(url.pathname);
    if (script) {
      const { bytes, headers } = encoded(script, request.headers);
      return respond(bytes as Uint8Array<ArrayBuffer>, 'text/javascript', headers);
    }
    if (url.pathname === '/style.css') return respond(style, 'text/css');
    if (url.pathname === TOKENS_PATH) return respond(tokens, 'text/css');
    // Theme deployments can replace a font at the same URL, so keep the default no-store.
    if (fonts.has(url.pathname) && request.method === 'GET') return new Response(fonts.get(url.pathname)!, { headers: { ...security, 'content-type': 'font/woff2' } });
    if (url.pathname === '/config.json') return respond(JSON.stringify(config), 'application/json');
    if (url.pathname.startsWith('/api/')) {
      const target = url.pathname.slice(4);
      if (!apiProxyAllowed(target, request.method)) return notFound();
      try {
        const response = await fetch(`${API}${target}`, {
          method: request.method,
          headers: proxyHeaders(request, server.requestIP(request)?.address),
          body: request.method === 'GET' ? undefined : await request.text(),
          redirect: 'error',
          signal: AbortSignal.timeout(35_000),
        });
        // Do not expose backend cookies, cache directives or arbitrary upstream headers.
        return new Response(response.body, { status: response.status, headers: { ...security, 'content-type': 'application/json' } });
      } catch { return new Response('{"error":"API_UNAVAILABLE"}', { status: 502, headers: { ...security, 'content-type': 'application/json' } }); }
    }
    if (url.pathname === '/' || url.pathname === '/connect' || url.pathname === '/execute' || url.pathname === '/sign' || url.pathname === '/callback') {
      return respond(page, 'text/html; charset=utf-8', callbackHeaders(prover, url.pathname, request.headers));
    }
    return notFound();
  },
});
console.log(`keychain on ${origin} (listening on port ${PORT})`);
