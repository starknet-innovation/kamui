import { assertMainnetRegistryMatchesClass, mainnetClassExecutor, SN_MAIN_CLASS_REGISTRIES, type ClassRegistry } from './class-registry';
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

const publicPosts = new Set(['/recover/status', '/deploy/authenticated', '/relay', '/sponsor', '/wallet/sponsor', '/registry/sessions', '/registry/sessions/list', '/registry/sessions/remove', '/recovery/guardian']);
/** Explicit routes only: never expose metrics, operator commands, or legacy proving. */
export function apiProxyAllowed(path: string, method: string): boolean {
  return method === 'POST' ? publicPosts.has(path) : method === 'GET' && (path === '/live' || path === '/health/api');
}

/**
 * The origin an app names in `/frame?app=...`, checked: a bare origin, https, or http on a
 * loopback name (a developer's app against a deployed keychain). It becomes the frame page's
 * `frame-ancestors`, so only that origin can embed it. Null for anything else.
 */
export function frameAncestor(app: string | null): string | null {
  if (!app || app.length > 300) return null;
  let url: URL;
  try { url = new URL(app); } catch { return null; }
  if (url.origin !== app || url.origin === 'null') return null;
  const loopback = url.hostname === 'localhost' || url.hostname.endsWith('.localhost') || url.hostname === '127.0.0.1' || url.hostname === '[::1]';
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) return null;
  return url.origin;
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

// Where the server serves the pinned runtime (prover/manifest.json) and the page loads it from.
// Named after the release: the files are served immutable, so a new release needs a new path.
export const PROVER_ASSETS = '/prover/v1.1.2/';

// src/proving.ts re-exports these as PROVING_RPC_ENDPOINT/PROVING_RPC_FALLBACK_ENDPOINT.
// The pinned transport fails over to the second endpoint itself, so both must be connectable.
export const SEPOLIA_PROVER_RPC = 'https://sepolia.nodes.starknet.org/rpc/v0_10';
export const SEPOLIA_PROVER_RPC_FALLBACK = 'https://api.zan.top/public/starknet-sepolia/rpc/v0_10';
// The pinned transport's mainnet allow-list (prover/anchored-rpc.mjs, RPC_NETWORKS.mainnet).
export const MAINNET_PROVER_RPC = 'https://mainnet.nodes.starknet.org/rpc/v0_10';
export const MAINNET_PROVER_RPC_FALLBACK = 'https://api.zan.top/public/starknet-mainnet/rpc/v0_10';

const nonzeroFelt = (value: string | undefined): value is string => !!value && /^0x[0-9a-fA-F]{1,64}$/.test(value) && BigInt(value) !== 0n;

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
  /** The page's RPC when none is configured. None on mainnet: it must be explicit. */
  defaultRpcUrl: string | undefined;
  eip191VerifierClass: string;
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
  if (chain === 'SN_SEPOLIA') return {
    chain,
    browserProving: true,
    proverRpcUrl: SEPOLIA_PROVER_RPC,
    proverRpcFallbackUrl: SEPOLIA_PROVER_RPC_FALLBACK,
    proverExecutor: env.PROVER_EXECUTOR_ADDRESS ?? deployments.PROVER_EXECUTOR_ADDRESS ?? '',
    jwkRegistry: env.JWK_REGISTRY_ADDRESS ?? prefixed('REGISTRY_ADDRESS') ?? '',
    classHash: env.KAMUI_ACCOUNT_CLASS_HASH ?? prefixed('KAMUI_ACCOUNT_CLASS_HASH'),
    defaultRpcUrl: 'https://sepolia.nodes.starknet.org/rpc/v0_10',
    eip191VerifierClass: env.EIP191_SECP256K1_VERIFIER_CLASS ?? deployments.EIP191_SECP256K1_VERIFIER_CLASS ?? '',
    ignored: [],
  };
  if (chain === 'SN_MAIN') {
    const classHash = env.KAMUI_ACCOUNT_CLASS_HASH ?? prefixed('KAMUI_ACCOUNT_CLASS_HASH');
    // The class decides the registry (class-registry.ts). A JWK_REGISTRY_ADDRESS that names
    // another one refuses startup: proofs against it would fail at submission, after minutes of proving.
    const entry = assertMainnetRegistryMatchesClass(classHash, { JWK_REGISTRY_ADDRESS: env.JWK_REGISTRY_ADDRESS }, registries);
    // A production class also pins its executor: PROVER_EXECUTOR_ADDRESS may be left unset, and
    // if set must be that executor or startup fails.
    const executor = entry?.production ? mainnetClassExecutor(entry, env.PROVER_EXECUTOR_ADDRESS) : undefined;
    const proving = !!entry?.production && nonzeroFelt(executor);
    return {
      chain,
      browserProving: proving,
      proverRpcUrl: proving ? MAINNET_PROVER_RPC : '',
      proverRpcFallbackUrl: proving ? MAINNET_PROVER_RPC_FALLBACK : '',
      proverExecutor: proving ? executor! : '',
      jwkRegistry: proving ? entry!.registry : '',
      classHash,
      defaultRpcUrl: undefined,
      eip191VerifierClass: env.EIP191_SECP256K1_VERIFIER_CLASS ?? prefixed('EIP191_SECP256K1_VERIFIER_CLASS') ?? '',
      ignored: proving ? [] : (['PROVER_EXECUTOR_ADDRESS', 'JWK_REGISTRY_ADDRESS'] as const).filter((name) => env[name]),
    };
  }
  throw new Error('CHAIN_ID must be SN_SEPOLIA or SN_MAIN');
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
