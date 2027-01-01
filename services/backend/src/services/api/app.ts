// Kamui: the api's routes, apart from the process that serves them (index.ts), so tests can
// drive every route with fakes. Each POST route goes through the same wrapper:
//
//   1. rate limits, per client and then global, before the body is read or anything is called;
//   2. the body is parsed and its required string fields checked;
//   3. the handler runs;
//   4. the outcome is counted, and a failure is logged as one line holding the route, the
//      status and an error code. Never the body, the client address or a free-form message.
import { RpcError } from 'starknet';
import { HttpError } from '../../http';
import { MINUTE, type Limiter } from '../../limiter';
import { errorCode, log } from '../../log';
import { metrics, renderMetrics } from '../../metrics';
import { clientAddress } from '../../net';
import type { RecoverContext, RecoverRequest } from '../recovery/recover';
import { knownClasses } from '../recovery/account-class';
import { relayProof, assertAnyProofProfileAvailable, assertProofProfileAvailable, parseRelayRequest, type RelayRequest } from '../recovery/relay';
import { sponsorOutsideExecution, type SponsorContext, type SponsorRequest } from '../recovery/sponsor';
import { listSessions, putSession, removeSession, type RegistryContext } from '../registry/registry';
import { type RecoveryJobsService, RecoveryJobs } from '../recovery/jobs';
import { prepareDeployment } from '../recovery/authenticated-deploy';
import { APP_KEY_HEADER, SPONSOR_TOKEN_HEADER } from '../sponsor/funding';
import { parseGraceSeconds } from '../sponsor/apps';
import { resetToken, type SignedAppRequest, signUp } from '../sponsor/signup';
import { KnownCredentials } from './known-credentials';
import { sponsorGuardianRecovery, type GuardianRecoveryRequest } from '../recovery/guardian-recovery';
import { sponsorFinishLogin, type FinishLoginRequest } from '../recovery/finish-login';
import type { UpgradeRequest } from '../recovery/upgrade';
import { sponsorUpgradeExecution, sponsorWalletManagement } from '../recovery/wallet-sponsor';

/** Attempts per minute: one client, and everyone together. */
export type RouteLimit = { perClient: number; global: number };
export type RouteName = 'recover' | 'poll' | 'relay' | 'deploy' | 'sponsor' | 'registry' | 'apps' | 'pass' | 'signup' | 'sponsorapp';

/**
 * Defaults. They bound attempts, not successes: budgets and hourly caps sit behind them.
 * Keep the recover limit for clients still calling the retired /recover route.
 */
export const DEFAULT_LIMITS: Record<RouteName, RouteLimit> = {
  recover: { perClient: 6, global: 60 },
  poll: { perClient: 120, global: 6000 },
  relay: { perClient: 10, global: 120 },
  deploy: { perClient: 6, global: 60 },
  sponsor: { perClient: 30, global: 600 },
  registry: { perClient: 60, global: 1200 },
  apps: { perClient: 30, global: 300 },
  // /apps/pass: a game's server asks once for each new player, all from one address.
  pass: { perClient: 120, global: 600 },
  signup: { perClient: 5, global: 60 },
  // /sponsor from an app whose credential was accepted before: per app, in place of `sponsor`.
  // A game's server sends every player's call from one address.
  sponsorapp: { perClient: 300, global: 1200 },
};

/** Reads RATE_LIMITS: `route=perClient/global` pairs separated by commas, e.g. `recover=3/30,sponsor=60/1200`. */
export function parseLimits(setting: string | undefined): Record<RouteName, RouteLimit> {
  const limits = structuredClone(DEFAULT_LIMITS);
  for (const part of (setting ?? '').split(',').map((p) => p.trim()).filter(Boolean)) {
    const match = /^([a-z]+)=(\d+)\/(\d+)$/.exec(part);
    if (!match || !(match[1]! in limits)) throw new Error(`RATE_LIMITS: cannot read "${part}"`);
    limits[match[1] as RouteName] = { perClient: Number(match[2]), global: Number(match[3]) };
  }
  return limits;
}

export type AppDeps = {
  chain: string;
  recoveryJobs?: RecoveryJobsService;
  ctx: RecoverContext;
  /** Restore fence, checked before any POST work, including status/replay reads. */
  admissionGuard?: () => void | Promise<void>;
  sponsor: SponsorContext;
  registry: RegistryContext;
  /** SPONSOR_APPS_SIGNUP: serve /apps/signup and /apps/token/reset. */
  appSignup?: boolean;
  limiter: Limiter;
  limits?: Record<RouteName, RouteLimit>;
  /** How many of our own proxies sit in front; see `clientAddress`. */
  trustedProxyHops?: number;
  /**
   * GET /metrics on this port is off unless a token is set, and then needs
   * `Authorization: Bearer <token>`. index.ts serves the metrics on a separate port instead.
   */
  metricsToken?: string;
  health?: { rotator?: () => Promise<unknown> };
};

type Handler = (body: any, client: string, req: Request) => Promise<unknown>;
type Route = { limit: RouteName; fields: string[]; handler: Handler; status?: number };

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => Response.json(body, { status, headers });

/**
 * Status and the text the client gets. Only our own codes are echoed. A handler refuses a
 * request with an HttpError; a plain Error whose message is one of our SCREAMING_CASE names
 * is a broken invariant (FUNDING_DEBIT_INVALID, TRANSACTION_HASH_MISMATCH), so it keeps its
 * name for the logs and the client but is a server failure, not the client's.
 */
export function describeError(e: unknown): { status: number; error: string } {
  if (e instanceof HttpError) return { status: e.status, error: e.message };
  // An RPC error's message repeats the request it was for (calldata, a proof), so it is not passed on.
  if (e instanceof RpcError) return { status: 502, error: 'RPC_ERROR' };
  const message = e instanceof Error ? e.message : '';
  if (/^[A-Z][A-Z0-9_]{2,40}$/.test(message)) return { status: 500, error: message };
  if (e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError' || /timed out|fetch failed|ECONN|socket/i.test(message))) return { status: 502, error: 'UPSTREAM_UNAVAILABLE' };
  return { status: 500, error: 'INTERNAL' };
}

/** The metrics as a Prometheus scrape answer. */
export const metricsResponse = () => new Response(renderMetrics(), { headers: { 'content-type': 'text/plain; version=0.0.4; charset=utf-8' } });

const describeJobError = (e: unknown) => {
  const described = describeError(e);
  // HttpError can wrap a remote error; jobs/status must never retain its free-form text.
  return { ...described, error: errorCode(new Error(described.error)) };
};

const outcome = (status: number) => (status < 400 ? 'ok' : status === 429 ? 'rate_limited' : status < 500 ? 'rejected' : 'failed');

export function buildApp(deps: AppDeps) {
  const jobs = deps.recoveryJobs ?? new RecoveryJobs();
  const { ctx } = deps;
  const limits = deps.limits ?? DEFAULT_LIMITS;
  const hops = deps.trustedProxyHops ?? 0;
  const known = new KnownCredentials();
  const signupContext = () => {
    const { registerApp, resetAppToken } = deps.sponsor.funding;
    if (!deps.appSignup || !registerApp || !resetAppToken) throw new HttpError(404, 'APPS_NOT_AVAILABLE');
    return { ...deps.registry, funding: deps.sponsor.funding };
  };

  const posts: Record<string, Route> = {
    '/recover': { limit: 'recover', fields: ['jobId', 'jwt', 'account', 'newPubkey', 'blinding', 'pepper'], handler: async () => { throw new HttpError(410, 'CLIENT_PROVING_REQUIRED'); } },
    '/recover/status': { limit: 'poll', fields: ['jobId'], handler: async (b) => { await jobs.reconcile(ctx.provider, b.jobId); return jobs.status(b.jobId); } },
    '/deploy': { limit: 'deploy', fields: ['aud', 'identity'], handler: async () => { throw new HttpError(410, 'AUTHENTICATED_DEPLOYMENT_REQUIRED'); } },
    '/deploy/authenticated': { limit: 'deploy', fields: ['jobId', 'jwt', 'account', 'newPubkey', 'blinding', 'pepper'], status: 202, handler: async (b: RecoverRequest & { jobId: string; pass?: string }, client) => {
      // A first deployment only makes sense where a proof can then be relayed.
      assertProofProfileAvailable(deps.chain, ctx.classHash);
      if (!jobs.durable) throw new HttpError(503, 'DURABLE_JOURNAL_REQUIRED');
      const request = { account: b.account, operation: 'deployment' as const, payload: [b.jwt, b.newPubkey, b.blinding, b.pepper, b.signature, b.keyProof, b.override ?? false] };
      if (!await jobs.hasSubmission(b.jobId, request)) {
        const work = await prepareDeployment(b, client, ctx);
        await jobs.submit(b.jobId, request, work, describeJobError);
      }
      return { jobId: b.jobId };
    } },
    '/relay': { limit: 'relay', fields: ['jobId', 'account', 'newPubkey', 'proof'], status: 202, handler: async (b: RelayRequest & { jobId: string }) => {
      // The account's own class is checked in relayProof once it is read.
      assertAnyProofProfileAvailable(deps.chain, knownClasses(ctx));
      parseRelayRequest(b, deps.chain);
      const request = { account: b.account, operation: 'relay' as const, payload: [b.newPubkey, b.signature, b.proof, b.proofFacts, b.override ?? false] };
      if (!await jobs.hasSubmission(b.jobId, request)) await jobs.assertAccountAvailable(b.account);
      if (!jobs.durable) throw new HttpError(503, 'DURABLE_JOURNAL_REQUIRED');
      await jobs.submit(b.jobId, request, (journal) => relayProof(b, ctx, journal), describeJobError);
      return { jobId: b.jobId };
    } },
    '/wallet/sponsor': { limit: 'sponsor', fields: ['account'], handler: (b: SponsorRequest) => sponsorWalletManagement(b, { ...deps.sponsor, chainId: deps.registry.chainId }) },
    '/wallet/upgrade/execute': { limit: 'sponsor', fields: ['account', 'opId', 'newClass'], handler: (b: UpgradeRequest) => sponsorUpgradeExecution(b, { ...deps.sponsor, chainId: deps.registry.chainId }) },
    '/recovery/guardian': { limit: 'sponsor', fields: ['account', 'action'], handler: (b: GuardianRecoveryRequest) => sponsorGuardianRecovery(b, { ...deps.sponsor, chainId: deps.registry.chainId }) },
    '/recovery/login': { limit: 'sponsor', fields: ['account', 'newPubkey'], handler: (b: FinishLoginRequest) => sponsorFinishLogin(b, { ...deps.sponsor, chainId: deps.registry.chainId }) },
    '/sponsor': { limit: 'sponsor', fields: ['account'], handler: (b: SponsorRequest, _client, req) => {
      const [appKey, token] = [req.headers.get(APP_KEY_HEADER), req.headers.get(SPONSOR_TOKEN_HEADER)];
      return sponsorOutsideExecution(b, appKey, deps.sponsor, token, () => known.add(appKey, token));
    } },
    // An app about itself, with the credential it sends to /sponsor. 404 unless SPONSOR_APPS=true.
    '/apps/usage': { limit: 'apps', fields: [], handler: async (_b, _client, req) => {
      if (!deps.sponsor.funding.appUsage) throw new HttpError(404, 'APPS_NOT_AVAILABLE');
      return deps.sponsor.funding.appUsage(req.headers.get(APP_KEY_HEADER), req.headers.get(SPONSOR_TOKEN_HEADER));
    } },
    '/apps/token/rotate': { limit: 'apps', fields: [], handler: async (b: { graceSeconds?: unknown }, _client, req) => {
      if (!deps.sponsor.funding.rotateAppToken) throw new HttpError(404, 'APPS_NOT_AVAILABLE');
      return deps.sponsor.funding.rotateAppToken(req.headers.get(APP_KEY_HEADER), req.headers.get(SPONSOR_TOKEN_HEADER), parseGraceSeconds(b.graceSeconds));
    } },
    '/apps/pass': { limit: 'pass', fields: [], handler: async (_b, _client, req) => {
      if (!deps.sponsor.funding.createSignupPass) throw new HttpError(404, 'APPS_NOT_AVAILABLE');
      return deps.sponsor.funding.createSignupPass(req.headers.get(APP_KEY_HEADER), req.headers.get(SPONSOR_TOKEN_HEADER));
    } },
    // Signed by the Starknet account that owns the app (sponsor/signup.ts). 404 unless SPONSOR_APPS_SIGNUP=true.
    '/apps/signup': { limit: 'signup', fields: ['account', 'name'], handler: async (b: SignedAppRequest) => signUp(b, signupContext()) },
    '/apps/token/reset': { limit: 'signup', fields: ['account', 'appKey'], handler: async (b: SignedAppRequest) => resetToken(b, signupContext()) },
    '/registry/sessions': { limit: 'registry', fields: ['account'], handler: (b) => putSession(b, deps.registry) },
    '/registry/sessions/list': { limit: 'registry', fields: ['account'], handler: (b) => listSessions(b, deps.registry) },
    '/registry/sessions/remove': { limit: 'registry', fields: ['account', 'publicKey'], handler: (b) => removeSession(b, deps.registry) },
  };

  const gets: Record<string, (req: Request) => Promise<Response> | Response> = {
    '/health/api': () =>
      json({
        ok: true,
        chain: deps.chain,
        deploys: ctx.deploysPerHour > 0,
        pepper_service: Boolean(ctx.pepper.serviceUrl),
        sponsor: deps.sponsor.funding.hasSponsorEnabled?.() ?? true,
        // False on a hosted deployment: the keychain then refuses a one-off transaction that the app
        // does not send itself, before the user approves it.
        sponsor_without_credential: deps.sponsor.funding.sponsorsWithoutCredential?.() ?? true,
        wallet: deps.sponsor.funding.hasWalletEnabled?.() ?? true,
        proving: 'browser',
      }),
    '/health/rotator': async () => json((await deps.health?.rotator?.()) ?? { ok: false, reason: 'not configured' }),
    // No dependencies: for a platform's liveness check.
    '/live': () => json({ ok: true }),
    '/metrics': (req) => {
      if (!deps.metricsToken) return json({ error: 'NOT_FOUND' }, 404);
      if (req.headers.get('authorization') !== `Bearer ${deps.metricsToken}`) return new Response('unauthorized\n', { status: 401 });
      return metricsResponse();
    },
  };

  /** Counts the request, per client or per app and then for everyone, or answers 429. */
  async function overLimit(path: string, route: Route, req: Request, client: string): Promise<Response | null> {
    const app = path === '/sponsor' ? known.find(req.headers.get(APP_KEY_HEADER), req.headers.get(SPONSOR_TOKEN_HEADER)) : null;
    const bucket = app ? 'sponsorapp' : route.limit;
    const limit = limits[bucket];
    for (const [scope, key, max] of [['client', `${bucket}:${app ?? client}`, limit.perClient], ['global', `${bucket}:*`, limit.global]] as const) {
      if (!(await deps.limiter.take(`route:${key}`, max, MINUTE))) {
        metrics.rateLimited.inc({ route: path, scope });
        return json({ error: 'RATE_LIMITED' }, 429, { 'retry-after': '60' });
      }
    }
    return null;
  }

  async function post(path: string, route: Route, req: Request, socketAddress: string | undefined): Promise<Response> {
    try { await deps.admissionGuard?.(); }
    catch (error) { const described = describeError(error); return json({ error: described.error }, described.status); }
    const client = clientAddress(socketAddress, req.headers.get('x-forwarded-for'), hops);
    const limited = await overLimit(path, route, req, client);
    if (limited) return limited;

    const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || typeof body !== 'object' || Array.isArray(body) || route.fields.some((f) => typeof body[f] !== 'string')) {
      return json({ error: 'BAD_REQUEST', detail: `body must be {${route.fields.join(', ')}}` }, 400);
    }
    try {
      return json(await route.handler(body, client, req), route.status ?? 200);
    } catch (e) {
      const { status, error } = describeError(e);
      if (e instanceof RpcError) metrics.outboundFailures.inc({ target: 'rpc' });
      log(status >= 500 ? 'error' : 'info', 'request_failed', { route: path, status, error: errorCode(e) });
      const retryAfter = e instanceof HttpError && e.retryAfterSeconds !== undefined ? e.retryAfterSeconds : 60;
      return json({ error }, status, status === 503 || status === 429 ? { 'retry-after': String(retryAfter) } : {});
    }
  }

  return {
    /** `socketAddress` is the peer of the connection, from the server. */
    async handle(req: Request, socketAddress?: string): Promise<Response> {
      const path = new URL(req.url).pathname;
      const route: Route | undefined = posts[path];
      const get: ((req: Request) => Promise<Response> | Response) | undefined = gets[path];
      if (!route && !get) return json({ error: 'NOT_FOUND' }, 404);
      if (req.method !== (route ? 'POST' : 'GET')) return json({ error: 'METHOD_NOT_ALLOWED' }, 405);
      let response: Response;
      try {
        response = route ? await post(path, route, req, socketAddress) : await get!(req);
      } catch (e) {
        log('error', 'request_failed', { route: path, status: 500, error: errorCode(e) });
        response = json({ error: 'INTERNAL' }, 500);
      }
      if (['/recover', '/recover/status', '/relay', '/deploy/authenticated', '/apps/usage', '/apps/token/rotate', '/apps/pass', '/apps/signup', '/apps/token/reset'].includes(path)) response.headers.set('cache-control', 'no-store');
      if (path !== '/metrics' && path !== '/live') metrics.requests.inc({ route: path, outcome: outcome(response.status) });
      return response;
    },
  };
}
