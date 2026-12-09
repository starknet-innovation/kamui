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

/** Routes an approved app's server calls with its own sponsor credential: the sponsored call, its usage, and replacing or ending the credential. */
const sponsorCredentialPosts = new Set(['/sponsor', '/sponsor/usage', '/sponsor/token/rotate', '/sponsor/token/revoke']);
/** Whether the caller's `x-kamui-sponsor-token` is passed on to this backend route. Exact paths, POST only. */
export function forwardsSponsorCredential(path: string, method: string): boolean {
  return method === 'POST' && sponsorCredentialPosts.has(path);
}
const publicPosts = new Set(['/recover/status', '/deploy/authenticated', '/relay', ...sponsorCredentialPosts, '/wallet/sponsor', '/registry/sessions', '/registry/sessions/list', '/registry/sessions/remove']);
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
