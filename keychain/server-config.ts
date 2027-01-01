import { legacyAccountClassHashes, sweepTokens, sameClass } from '@kamui/shared/account-classes';
import { availableLocales, UNREVIEWED_LOCALES } from './src/i18n';
import { nftCollections, type NftCollection } from '@kamui/shared/nft-collections';
import { assertMainnetRegistryMatchesClass, mainnetClassExecutor, mainnetClassRegistry, SN_MAIN_CLASS_REGISTRIES, type ClassRegistry } from '@kamui/shared/class-registry';

/**
 * The languages the page speaks, as /config.json lists them for apps and <html data-locales>
 * tells the page: the tables a native speaker has reviewed, plus the unreviewed ones that
 * `KAMUI_UNREVIEWED_LOCALES` names (comma separated), for a review deployment or the tests. A
 * name with no unreviewed table refuses to start, so a typo cannot pass unnoticed.
 */
export function keychainLocales(unreviewed: string | undefined): string[] {
  const enabled = (unreviewed ?? '').split(',').map((tag) => tag.trim()).filter(Boolean);
  const unknown = enabled.filter((tag) => !UNREVIEWED_LOCALES.includes(tag));
  if (unknown.length) throw new Error(`KAMUI_UNREVIEWED_LOCALES names a language with no unreviewed table: ${unknown.join(', ')} (unreviewed: ${UNREVIEWED_LOCALES.join(', ') || 'none'})`);
  return availableLocales(enabled);
}

/** Public OAuth origin is configured by the operator, never inferred from request headers. */
export function keychainOrigin(settings: { port: number; publicOrigin?: string }): { origin: string; redirectUri: string } {
  if (!Number.isInteger(settings.port) || settings.port < 1 || settings.port > 65535) throw new Error('PORT must be an integer from 1 to 65535');
  if (settings.publicOrigin === undefined) {
    const origin = `http://localhost:${settings.port}`;
    return { origin, redirectUri: `${origin}/callback` };
  }
  const configured = settings.publicOrigin;
  let url: URL;
  try { url = new URL(configured); }
  catch { throw new Error('KEYCHAIN_PUBLIC_ORIGIN must be a bare HTTPS origin'); }
  const authorityOnly = /^https:\/\/[^/\\?#\s]+\/?$/.test(configured);
  const labels = url.hostname.split('.');
  const dnsLabel = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
  const dnsName = labels.length >= 2 && labels.every((label) => dnsLabel.test(label)) && /[a-z]/.test(labels.at(-1)!);
  if (!authorityOnly || configured !== configured.trim() || url.protocol !== 'https:' || !dnsName ||
      url.hostname === 'localhost' || url.hostname.endsWith('.localhost') ||
      url.username || url.password || url.pathname !== '/' || url.search || url.hash ||
      configured.includes('?') || configured.includes('#')) {
    throw new Error('KEYCHAIN_PUBLIC_ORIGIN must be a bare HTTPS DNS origin without credentials, path, query or fragment');
  }
  return { origin: url.origin, redirectUri: `${url.origin}/callback` };
}

/** The routes an app's server calls with its own sponsor token. The token is forwarded to no other. */
export const sponsorTokenPosts: ReadonlySet<string> = new Set(['/sponsor', '/apps/usage', '/apps/token/rotate', '/apps/pass']);
const publicPosts = new Set(['/recover/status', '/deploy/authenticated', '/relay', '/wallet/sponsor', '/wallet/upgrade/execute', '/registry/sessions', '/registry/sessions/list', '/registry/sessions/remove', '/recovery/guardian', '/recovery/login', '/apps/signup', '/apps/token/reset', ...sponsorTokenPosts]);
/** Explicit routes only: never expose metrics, operator commands, or legacy proving. */
export function apiProxyAllowed(path: string, method: string): boolean {
  return method === 'POST' ? publicPosts.has(path) : method === 'GET' && (path === '/live' || path === '/health/api');
}

export function publicHttpsUrl(value: string | undefined, name: string): string {
  let url: URL;
  try { if (!value) throw Error(); url = new URL(value); } catch { throw new Error(`${name}_INVALID`); }
  if (url.protocol !== 'https:' || url.username || url.password || url.hash || url.search) throw new Error(`${name}_INVALID`);
  return value!;
}

/**
 * KEYCHAIN_TRUST_PROXY: how the keychain reads the X-Forwarded-For it receives.
 * - unset/false (production): ignored; the socket peer alone is forwarded.
 * - true: the whole header is kept and the socket peer appended (a proxy in front, such as the
 *   lean host's Caddy, that replaces the header with the client address).
 * - a number N from 1 to 9: only the Nth entry from the right is the client, and it alone is
 *   forwarded. Behind a Google external Application Load Balancer and Cloud Run use 2: the load
 *   balancer appends `<client>,<load balancer ip>`, and the socket peer is Cloud Run's internal
 *   proxy, which says nothing about the client.
 */
export type TrustProxy = { mode: 'none' } | { mode: 'append' } | { mode: 'hops'; hops: number };

export function trustProxySetting(value: string | undefined, production: boolean): TrustProxy {
  if (!production) return { mode: 'append' };
  if (value === undefined || value === '' || value === 'false') return { mode: 'none' };
  if (value === 'true') return { mode: 'append' };
  if (/^[1-9]$/.test(value)) return { mode: 'hops', hops: Number(value) };
  throw new Error('KEYCHAIN_TRUST_PROXY must be true, false or a hop count from 1 to 9');
}

/** The X-Forwarded-For to send to the API, or undefined to send none. */
/**
 * KEYCHAIN_HSTS: whether every response carries Strict-Transport-Security. The keychain cannot
 * tell how a request reached it: behind Cloud Run and a load balancer every request arrives over
 * plain http, and X-Forwarded-Proto is a header any client can write on a path without a trusted
 * proxy. So the operator says it: `true` wherever the public origin is served over https only,
 * which is every deployment with KEYCHAIN_PUBLIC_ORIGIN. Off by default, so the local http server
 * sends none. No `preload`: that is a one-way registration the operator submits on purpose.
 */
export function hstsHeader(value: string | undefined): string | null {
  if (value === undefined || value === '' || value === 'false') return null;
  if (value === 'true') return 'max-age=31536000; includeSubDomains';
  throw new Error('KEYCHAIN_HSTS must be true or false');
}

export function forwardedFor(incoming: string | null, peer: string | undefined, trust: TrustProxy): string | undefined {
  if (trust.mode === 'hops') {
    const chain = (incoming ?? '').split(',').map((part) => part.trim()).filter(Boolean);
    const client = chain[chain.length - trust.hops];
    // Too short a header means the request did not come through the trusted proxies: send
    // nothing, so the API falls back to its own peer rather than to a client-chosen value.
    return client && client.length <= 64 ? client : undefined;
  }
  return [trust.mode === 'append' ? incoming : undefined, peer].filter(Boolean).join(', ') || undefined;
}

/**
 * The pinned prover releases this build ships. Starknet accepts the proofs of one circuit at a time
 * and each network changes circuit on its own day, so the operator picks the release per
 * deployment (KEYCHAIN_PROVER). `dir` holds the release's files and manifest.json; `assets` is where
 * the server serves them and the page loads them from. The path is named after the release because
 * the files are served immutable.
 */
export const PROVERS = {
  'v1.1.2': { dir: 'prover', assets: '/prover/v1.1.2/' },
  'v2.0.0': { dir: 'prover/v2.0.0', assets: '/prover/v2.0.0/' },
  'v2.0.1': { dir: 'prover/v2.0.1', assets: '/prover/v2.0.1/' },
  'v2.1.0': { dir: 'prover/v2.1.0', assets: '/prover/v2.1.0/', threads: true },
  'v2.2.0': { dir: 'prover/v2.2.0', assets: '/prover/v2.2.0/', threads: true },
  'v2.3.0': { dir: 'prover/v2.3.0', assets: '/prover/v2.3.0/', threads: true },
  'v2.3.1': { dir: 'prover/v2.3.1', assets: '/prover/v2.3.1/', threads: true },
} as const;
export type ProverName = keyof typeof PROVERS;

/** Whether the release also has a prover module that uses several threads (src/proving.ts). */
export const hasThreads = (prover: ProverName): boolean => 'threads' in PROVERS[prover];
/**
 * What a release with threads adds to every response. WebAssembly threads need a cross-origin
 * isolated page. Document-Isolation-Policy isolates this page alone and keeps `window.opener`,
 * which popup mode uses. Workers and their scripts need it too. Only Chromium knows it. Firefox and
 * Safari need Cross-Origin-Embedder-Policy on the same responses, and Cross-Origin-Opener-Policy on
 * the page (`callbackHeaders`).
 */
export const isolationHeaders = (prover: ProverName): Record<string, string> =>
  hasThreads(prover) ? { 'document-isolation-policy': 'isolate-and-require-corp', 'cross-origin-embedder-policy': 'require-corp' } : {};
/**
 * What a release with threads adds to the page the issuer returns to, the one that proves, in a
 * browser without Document-Isolation-Policy. Cross-Origin-Opener-Policy cuts `window.opener`. In
 * popup mode the app has been told by then that this may happen (`noteLeavingForIssuer` in
 * src/request.ts), and issuers do it too, so no other page gets the header. Chromium is told by the
 * client hint it sends with every request to a secure origin.
 */
export const callbackHeaders = (prover: ProverName, path: string, request: Headers): Record<string, string> =>
  hasThreads(prover) && path === '/callback' && !request.has('sec-ch-ua') ? { 'cross-origin-opener-policy': 'same-origin' } : {};
/** Whether the browser takes Brotli. Browsers ask for it over https, and on localhost. */
export const takesBrotli = (request: Headers): boolean =>
  (request.get('accept-encoding') ?? '').split(',').some((item) => {
    const [name, ...parameters] = item.split(';').map((part) => part.trim());
    return name === 'br' && !parameters.some((parameter) => /^q=0(\.0*)?$/.test(parameter));
  });
/** A file to send: as it is, or compressed when there is such a copy and the browser takes it. */
export type Asset = { raw: Uint8Array; br?: Uint8Array };
export const encoded = ({ raw, br }: Asset, request: Headers): { bytes: Uint8Array; headers: Record<string, string> } => {
  if (!br) return { bytes: raw, headers: {} };
  return takesBrotli(request)
    ? { bytes: br, headers: { 'content-encoding': 'br', vary: 'accept-encoding' } }
    : { bytes: raw, headers: { vary: 'accept-encoding' } };
};

export const DEFAULT_PROVER: ProverName = 'v1.1.2';

/** KEYCHAIN_PROVER: the release to prove with. Unset or empty is the default; an unknown name stops the server. */
export function proverSetting(value: string | undefined): ProverName {
  if (!value) return DEFAULT_PROVER;
  if (!Object.hasOwn(PROVERS, value)) throw new Error(`KEYCHAIN_PROVER must be one of ${Object.keys(PROVERS).join(', ')}`);
  return value as ProverName;
}

// src/proving.ts re-exports these as PROVING_RPC_ENDPOINT/PROVING_RPC_FALLBACK_ENDPOINT.
// The pinned transport fails over to the second endpoint itself, so both must be connectable.
export const SEPOLIA_PROVER_RPC = 'https://sepolia.nodes.starknet.org/rpc/v0_10';
export const SEPOLIA_PROVER_RPC_FALLBACK = 'https://api.zan.top/public/starknet-sepolia/rpc/v0_10';
// The pinned transport's mainnet allow-list (prover/anchored-rpc.mjs, RPC_NETWORKS.mainnet).
export const MAINNET_PROVER_RPC = 'https://mainnet.nodes.starknet.org/rpc/v0_10';
export const MAINNET_PROVER_RPC_FALLBACK = 'https://api.zan.top/public/starknet-mainnet/rpc/v0_10';

const nonzeroFelt = (value: string | undefined): value is string => !!value && /^0x[0-9a-fA-F]{1,64}$/.test(value) && BigInt(value) !== 0n;

export type LegacyClass = { classHash: string; jwkRegistry: string; proverExecutor: string };

/** The chain-dependent part of the keychain's public settings. */
export type ChainProfile = {
  chain: 'SN_SEPOLIA' | 'SN_MAIN';
  /** Google and Apple sign-in need browser proving. On mainnet it is on only for a class marked production in class-registry.ts, which pins its registry and executor. */
  browserProving: boolean;
  /** Empty when browserProving is false: the page then connects to no prover node. */
  proverRpcUrl: string;
  proverRpcFallbackUrl: string;
  proverExecutor: string;
  jwkRegistry: string;
  classHash: string | undefined;
  /**
   * Classes of accounts this keychain still serves but no longer creates (KAMUI_LEGACY_ACCOUNT_CLASS_HASHES
   * or <CHAIN>_KAMUI_LEGACY_ACCOUNT_CLASS_HASHES). Each names the registry and executor a Google
   * or Apple sign-in to such an account proves against; empty strings mean it cannot prove here
   * (a mainnet class that is not production) and only passkeys and guardians sign in to it.
   */
  legacyClasses: LegacyClass[];
  /** The tokens "Move to your new account" moves: STRK, ETH and SWEEP_TOKENS / <CHAIN>_SWEEP_TOKENS. */
  sweepTokens: string[];
  /** The NFT collections the account page shows and sends from: NFT_COLLECTIONS / <CHAIN>_NFT_COLLECTIONS. None by default. */
  nftCollections: NftCollection[];
  /** The page's RPC when none is configured. None on mainnet: it must be explicit. */
  defaultRpcUrl: string | undefined;
  /** Settings this chain does not use and that were set anyway, for a warning at startup. */
  ignored: string[];
};

/**
 * CHAIN_ID selects the profile: SN_SEPOLIA is the Sepolia keychain, which behaves as before once
 * CHAIN_ID is set. SN_MAIN proves in the browser (Google and Apple sign-in) only when the
 * configured class has a production entry in class-registry.ts, which names its registry and its
 * executor; JWK_REGISTRY_ADDRESS and PROVER_EXECUTOR_ADDRESS may be left unset, and if set must
 * name those or startup fails. Otherwise it offers passkey sign-in and guardian recovery only.
 * In production CHAIN_ID is required:
 * a mainnet container that lost it must not start as a Sepolia keychain, so a production Sepolia
 * deployment must set CHAIN_ID=SN_SEPOLIA before it runs this image (see infra/gcp/README.md).
 * Unset means SN_SEPOLIA only in local development and the browser tests. Each value is read from
 * the generic environment name, then the chain-prefixed environment name
 * (SN_MAIN_KAMUI_ACCOUNT_CLASS_HASH, ...), then the backend's deployments.env.
 */
export function chainProfile(env: Record<string, string | undefined>, deployments: Record<string, string | undefined>, production = false, registries: Readonly<Record<string, ClassRegistry>> = SN_MAIN_CLASS_REGISTRIES): ChainProfile {
  if (production && !env.CHAIN_ID) throw new Error('CHAIN_ID is required in production (SN_SEPOLIA or SN_MAIN)');
  const chain = env.CHAIN_ID || 'SN_SEPOLIA';
  // The chain-prefixed names are read from the environment as well as from deployments.env,
  // which the production image does not carry.
  const prefixed = (name: string) => env[`${chain}_${name}`] ?? deployments[`${chain}_${name}`];
  // The shared readers take one map: the environment over the backend's file, as everywhere here.
  const vars: Record<string, string | undefined> = { ...deployments };
  for (const [name, value] of Object.entries(env)) if (value !== undefined) vars[name] = value;
  const classHash = env.KAMUI_ACCOUNT_CLASS_HASH ?? prefixed('KAMUI_ACCOUNT_CLASS_HASH');
  // The classes still served next to the current one; the current one is never listed as legacy.
  const legacy = legacyAccountClassHashes(chain, vars).filter((hash) => !sameClass(hash, classHash));
  const tokens = sweepTokens(chain, vars);
  const nfts = () => nftCollections(chain, vars);
  if (chain === 'SN_SEPOLIA') return { ...sepoliaProfile(env, deployments, prefixed, classHash, legacy, tokens), nftCollections: nfts() };
  if (chain === 'SN_MAIN') return { ...mainnetProfile(env, classHash, legacy, tokens, registries), nftCollections: nfts() };
  throw new Error('CHAIN_ID must be SN_SEPOLIA or SN_MAIN');
}

function sepoliaProfile(env: Record<string, string | undefined>, deployments: Record<string, string | undefined>, prefixed: (name: string) => string | undefined, classHash: string | undefined, legacy: readonly string[], tokens: ChainProfile['sweepTokens']): Omit<ChainProfile, 'nftCollections'> {
  const proverExecutor = env.PROVER_EXECUTOR_ADDRESS ?? deployments.PROVER_EXECUTOR_ADDRESS ?? '';
  const jwkRegistry = env.JWK_REGISTRY_ADDRESS ?? prefixed('REGISTRY_ADDRESS') ?? '';
  return {
    chain: 'SN_SEPOLIA',
    browserProving: true,
    proverRpcUrl: SEPOLIA_PROVER_RPC,
    proverRpcFallbackUrl: SEPOLIA_PROVER_RPC_FALLBACK,
    proverExecutor,
    jwkRegistry,
    classHash,
    // Every Sepolia class is built for the one Sepolia registry, so a legacy class proves as the current one does.
    legacyClasses: legacy.map((hash) => ({ classHash: hash, jwkRegistry, proverExecutor })),
    sweepTokens: tokens,
    defaultRpcUrl: 'https://sepolia.nodes.starknet.org/rpc/v0_10',
    ignored: [],
  };
}

function mainnetProfile(env: Record<string, string | undefined>, classHash: string | undefined, legacy: readonly string[], tokens: ChainProfile['sweepTokens'], registries: Readonly<Record<string, ClassRegistry>>): Omit<ChainProfile, 'nftCollections'> {
  const legacyClasses = legacy.map((hash) => mainnetLegacyClass(hash, registries));
  // The class decides the registry (class-registry.ts). A JWK_REGISTRY_ADDRESS that names
  // another one refuses startup: proofs against it would fail at submission, after minutes of proving.
  const entry = assertMainnetRegistryMatchesClass(classHash, { JWK_REGISTRY_ADDRESS: env.JWK_REGISTRY_ADDRESS }, registries);
  // A production class also pins its executor: PROVER_EXECUTOR_ADDRESS may be left unset, and
  // if set must be that executor or startup fails.
  const executor = entry?.production ? mainnetClassExecutor(entry, env.PROVER_EXECUTOR_ADDRESS) : undefined;
  const proving = !!entry?.production && nonzeroFelt(executor);
  return {
    chain: 'SN_MAIN',
    browserProving: proving,
    proverRpcUrl: proving ? MAINNET_PROVER_RPC : '',
    proverRpcFallbackUrl: proving ? MAINNET_PROVER_RPC_FALLBACK : '',
    proverExecutor: proving ? executor! : '',
    jwkRegistry: proving ? entry!.registry : '',
    classHash,
    legacyClasses,
    sweepTokens: tokens,
    defaultRpcUrl: undefined,
    ignored: proving ? [] : (['PROVER_EXECUTOR_ADDRESS', 'JWK_REGISTRY_ADDRESS'] as const).filter((name) => env[name]),
  };
}

/**
 * A legacy class on mainnet proves against the registry and executor its own table entry pins,
 * and only if it is production; otherwise it is served for passkeys and guardians alone.
 */
function mainnetLegacyClass(classHash: string, registries: Readonly<Record<string, ClassRegistry>>): ChainProfile['legacyClasses'][number] {
  const known = mainnetClassRegistry(classHash, registries);
  const proves = !!known?.production && nonzeroFelt(known.executor);
  return { classHash, jwkRegistry: proves ? known!.registry : '', proverExecutor: proves ? known!.executor! : '' };
}

/** A chain name as the felt a node returns: SN_MAIN -> 0x534e5f4d41494e. */
export function chainIdFelt(chain: string): string {
  return '0x' + Array.from(new TextEncoder().encode(chain), (b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Asks the page's public RPC for its chain. 'match' and 'mismatch' are answers; 'unavailable'
 * means the node could not be asked or answered something that is not a chain id, so the
 * caller retries. Only URLs the page itself uses are asked, and nothing is sent but the call.
 */
export async function rpcChainCheck(rpcUrl: string, chain: string, send: typeof fetch = fetch, timeoutMs = 10_000): Promise<'match' | 'mismatch' | 'unavailable'> {
  let answer: unknown;
  try {
    const response = await send(rpcUrl, {
      method: 'POST', headers: { 'content-type': 'application/json' }, redirect: 'error',
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'starknet_chainId', params: [] }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    answer = ((await response.json()) as { result?: unknown }).result;
  } catch { return 'unavailable'; }
  if (typeof answer !== 'string' || !/^0x[0-9a-fA-F]{1,64}$/.test(answer)) return 'unavailable';
  return BigInt(answer) === BigInt(chainIdFelt(chain)) ? 'match' : 'mismatch';
}

/**
 * `bytes` as a stream of `size`-byte views (1 MiB by default), so a response built from it has no
 * Content-Length and is sent chunked. Cloud Run refuses a fixed-length HTTP/1 response over 32 MiB,
 * and the pinned sequencer prover is ~77 MB (the prover route in server.ts).
 */
export function chunked(bytes: Uint8Array, size = 1 << 20): ReadableStream<Uint8Array> {
  let offset = 0;
  return new ReadableStream({
    pull(controller) {
      if (offset >= bytes.byteLength) return controller.close();
      controller.enqueue(bytes.subarray(offset, offset + size));
      offset += size;
    },
  });
}

/**
 * The one upstream header the API proxy passes on: how long a refusal for too many requests or a
 * spent budget lasts, in whole seconds, so the page can say when to try again. Only on a 429, and
 * only digits.
 */
export function budgetWait(response: Pick<Response, 'status' | 'headers'>): Record<string, string> {
  const wait = response.headers.get('retry-after');
  return response.status === 429 && wait !== null && /^\d{1,9}$/.test(wait) ? { 'retry-after': wait } : {};
}
