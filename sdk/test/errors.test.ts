// Structured service errors, the sponsor error, its table of meanings, and the guard that keeps the table complete:
// every code the backend's source can answer on /sponsor has an entry, so an app never has to
// switch on strings the SDK does not know about.
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beginLogin, fetchPepper, httpRecoverBackend, KamuiServiceError, newKeyPair, registryClient, KamuiSponsorError, SPONSOR_ERRORS, describeSponsorError, parseRetryAfter, sponsor } from '../src';

const ACCOUNT = '0x3ec3b3ead6762ecf0172e0d5e3f9df472e66608e3f483f300a784dc9652d193';
const call = { contractAddress: ACCOUNT, entrypoint: 'execute_from_outside_v2', calldata: ['0x1', '0x2'] };
const failing = (status: number, body: unknown, headers: Record<string, string> = {}) => async () => Response.json(body, { status, headers });
const caught = (p: Promise<unknown>) => p.then(() => { throw new Error('resolved'); }, (e: unknown) => e as KamuiServiceError);

describe('KamuiServiceError', () => {
  test('pepper refusals carry retry timing and malformed replies carry no response data', async () => {
    const device = newKeyPair();
    const args = { device, attempt: beginLogin('google', device.publicKey), idToken: 'token', serviceUrl: 'u' };
    const limited = await caught(fetchPepper({ ...args, fetch: failing(429, { error: 'RATE_LIMITED' }, { 'retry-after': '5' }) }));
    expect(limited).toBeInstanceOf(KamuiServiceError);
    expect(limited).toMatchObject({ service: 'pepper', code: 'RATE_LIMITED', status: 429, retryAfterMs: 5000, message: 'pepper service: RATE_LIMITED' });
    const malformed = await caught(fetchPepper({ ...args, fetch: failing(200, { pepper: '0x1234' }) }));
    expect(malformed).toMatchObject({ code: 'MISSING_KEY_VERSION', status: 200, message: 'pepper service: no key version in the answer' });
    expect(JSON.stringify(malformed)).not.toContain('0x1234');
  });

  test('recovery separates the service detail and uses the job status for a failed job', async () => {
    const refused = httpRecoverBackend<Record<string, never>>('u', failing(400, { error: 'PEPPER_SERVICE: BAD_JWT' }));
    expect(await caught(refused.recover({}))).toMatchObject({
      service: 'recovery', code: 'PEPPER_SERVICE', detail: 'BAD_JWT', status: 400, message: 'recover API: PEPPER_SERVICE: BAD_JWT',
    });
    const failed = httpRecoverBackend<Record<string, never>>('u', async (url, init) => url.endsWith('/status')
      ? Response.json({ status: 'failed', httpStatus: 409, error: 'RECOVERY_INTERRUPTED' })
      : Response.json({ jobId: JSON.parse(init.body).jobId }, { status: 202 }));
    expect(await caught(failed.recover({}))).toMatchObject({
      service: 'recovery', status: 409, code: 'RECOVERY_INTERRUPTED',
      message: 'recover API: RECOVERY_INTERRUPTED; recovery was interrupted. Start a fresh sign-in to continue',
    });
  });

  test('registry clients distinguish a refusal, a missing code and a malformed listing', async () => {
    const list = (status: number, body: unknown) => registryClient({
      apiUrl: 'u', chainId: '0x1', account: ACCOUNT, sign: async () => [], fetch: failing(status, body),
    }).list();
    expect(await caught(list(409, { error: 'REGISTRY_FULL' }))).toMatchObject({ service: 'registry', code: 'REGISTRY_FULL', status: 409 });
    expect(await caught(list(502, null))).toMatchObject({ code: 'HTTP_ERROR', status: 502, message: 'registry: 502' });
    expect(await caught(list(200, {}))).toMatchObject({ code: 'MALFORMED_SESSION_LIST', status: 200 });
  });
});

describe('KamuiSponsorError', () => {
  test('a refusal carries the code, the status and the message apps matched on before', async () => {
    const error = await caught(sponsor('u', call, failing(429, { error: 'RATE_LIMITED' }, { 'retry-after': '60' })));
    expect(error).toBeInstanceOf(KamuiSponsorError);
    expect(error).toBeInstanceOf(KamuiServiceError);
    expect(error.service).toBe('sponsor');
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe('KamuiSponsorError');
    expect(error.message).toBe('sponsor: RATE_LIMITED');
    expect([error.code, error.status, error.retryAfterMs, error.detail]).toEqual(['RATE_LIMITED', 429, 60_000, undefined]);
  });

  test('REVERTED keeps the contract\'s reason in detail and in the message', async () => {
    const error = await caught(sponsor('u', call, failing(400, { error: 'REVERTED: Kamui: invalid session' })));
    expect(error.message).toBe('sponsor: REVERTED: Kamui: invalid session');
    expect([error.code, error.status, error.detail, error.retryAfterMs]).toEqual(['REVERTED', 400, 'Kamui: invalid session', undefined]);
    expect(describeSponsorError(error.code).retry).toBe('never');
  });

  test('a busy relayer says to retry at once, with the header\'s delay', async () => {
    const error = await caught(sponsor('u', call, failing(503, { error: 'RELAYER_BUSY' }, { 'retry-after': '1' })));
    expect([error.code, error.status, error.retryAfterMs]).toEqual(['RELAYER_BUSY', 503, 1000]);
    expect(describeSponsorError(error.code)).toMatchObject({ retry: 'now', spent: false });
  });

  test('a 429 or 503 whose retry-after is unreadable (cross-origin) gets the backend\'s defaults', async () => {
    const busy = await caught(sponsor('u', call, failing(503, { error: 'RELAYER_BUSY' })));
    const limited = await caught(sponsor('u', call, failing(429, { error: 'RATE_LIMITED' })));
    const refused = await caught(sponsor('u', call, failing(400, { error: 'BAD_CALLDATA' })));
    expect([busy.retryAfterMs, limited.retryAfterMs, refused.retryAfterMs]).toEqual([1000, 60_000, undefined]);
  });

  test('an answer without a code keeps the status as the message, as before', async () => {
    const error = await caught(sponsor('u', call, async () => new Response('<html>Bad gateway</html>', { status: 502 })));
    expect(error.message).toBe('sponsor: 502');
    expect([error.code, error.status, error.detail]).toEqual(['HTTP_ERROR', 502, undefined]);
    const other = await caught(sponsor('u', call, failing(500, { error: 42 })));
    expect([other.message, other.code, other.status]).toEqual(['sponsor: 500', 'HTTP_ERROR', 500]);
  });

  test('a 2xx without a transaction hash is NO_TRANSACTION_HASH', async () => {
    const error = await caught(sponsor('u', call, failing(200, {})));
    expect([error.message, error.code, error.status]).toEqual(['sponsor: no transaction hash in the answer', 'NO_TRANSACTION_HASH', 200]);
    expect(describeSponsorError(error.code).retry).toBe('check-chain');
  });

  test('a request that never got an answer is NETWORK with status 0 and the browser\'s text as detail', async () => {
    const cause = new TypeError('Failed to fetch');
    const error = await caught(sponsor('u', call, async () => { throw cause; }));
    expect(error).toBeInstanceOf(KamuiSponsorError);
    expect([error.code, error.status, error.detail, error.message]).toEqual(['NETWORK', 0, 'Failed to fetch', 'sponsor: NETWORK: Failed to fetch']);
    expect(error.cause).toBe(cause);
    expect([describeSponsorError('NETWORK').retry, describeSponsorError('NETWORK').spent]).toEqual(['check-chain', 'unknown']);
  });

  test('the route\'s free text is not put into the message as is: the fields keep it, the message is cleaned', async () => {
    // A route is the app's own. Text that is not a code reads as the status; the object keeps what was sent.
    const phishing = await caught(sponsor('u', call, failing(503, { error: 'Call +1 555 0100 now to unlock your wallet' })));
    expect(phishing.message).toBe('sponsor: 503');
    expect([phishing.code, phishing.status, phishing.detail]).toEqual(['Call +1 555 0100 now to unlock your wallet', 503, undefined]);
    const lower = await caught(sponsor('u', call, failing(400, { error: 'bad thing: happened' })));
    expect([lower.message, lower.code, lower.detail]).toEqual(['sponsor: 400', 'bad thing', 'happened']);
    // A detail after a real code is kept, with control characters removed and a bound on its length.
    const long = 'x'.repeat(300);
    const verbose = await caught(sponsor('u', call, failing(400, { error: `REVERTED: line one\n\u001b[31mline two\u0000 ${long}` })));
    expect(verbose.code).toBe('REVERTED');
    expect(verbose.detail).toBe(`line one\n\u001b[31mline two\u0000 ${long}`);
    expect(verbose.message).toBe(`sponsor: REVERTED: line one [31mline two ${'x'.repeat(120 - 'line one [31mline two '.length)} [truncated]`);
    expect(verbose.message).not.toContain('\n');
    expect(verbose.message.length).toBeLessThan(160);
    // The NETWORK detail (the browser's text) is bounded the same way.
    const chatty = await caught(sponsor('u', call, async () => { throw new TypeError(`fetch failed ${long}`); }));
    expect(chatty.message).toEndWith(' [truncated]');
    expect(chatty.detail).toBe(`fetch failed ${long}`);
  });

  test('misuse stays a plain Error, so it is not mistaken for the route\'s answer', async () => {
    const error = await caught(sponsor('u', { ...call, entrypoint: 'transfer' }));
    expect(error).not.toBeInstanceOf(KamuiSponsorError);
    expect(error.message).toBe('sponsor: only outside executions can be sponsored');
  });

  test('retry-after is read as seconds or as an HTTP date', () => {
    const now = Date.parse('2026-12-11T12:00:00Z');
    expect(parseRetryAfter('60')).toBe(60_000);
    expect(parseRetryAfter(' 1 ')).toBe(1000);
    expect(parseRetryAfter('Thu, 11 Dec 2026 12:00:30 GMT', now)).toBe(30_000);
    expect(parseRetryAfter('Thu, 11 Dec 2026 11:00:00 GMT', now)).toBe(0);
    expect(parseRetryAfter(null)).toBeUndefined();
    expect(parseRetryAfter('')).toBeUndefined();
    expect(parseRetryAfter('soon')).toBeUndefined();
  });
});

describe('describeSponsorError', () => {
  test('every entry has a title, a hint, a retry and a spent verdict', () => {
    for (const [code, entry] of Object.entries(SPONSOR_ERRORS)) {
      expect(code).toMatch(/^[A-Z][A-Z0-9_]+$/);
      expect(entry.title.length).toBeGreaterThan(10);
      expect(entry.hint.length).toBeGreaterThan(10);
      expect(['now', 'later', 'never', 'check-chain']).toContain(entry.retry);
      expect([true, false, 'unknown']).toContain(entry.spent);
    }
  });

  test('an unknown code gets a generic answer that names it', () => {
    expect(describeSponsorError('MY_ROUTE_CODE')).toMatchObject({ retry: 'later', spent: 'unknown' });
    expect(describeSponsorError('MY_ROUTE_CODE').hint).toContain('MY_ROUTE_CODE');
  });

  test("knows the docs' sponsor route's own refusal, and every code that route answers", () => {
    expect(describeSponsorError('FORBIDDEN')).toMatchObject({ retry: 'never', spent: false });
    const route = readFileSync(join(import.meta.dir, '../../docs/snippets/server/sponsor-route.ts'), 'utf8');
    const codes = [...route.matchAll(/error: '([A-Z][A-Z0-9_]*)'/g)].map(([, code]) => code!);
    expect(codes).toContain('FORBIDDEN');
    for (const code of codes) expect(code in SPONSOR_ERRORS, `${code} is answered by the docs' route but not described`).toBe(true);
  });

  test('has an entry for every code the backend source can answer on /sponsor', () => {
    // The files on the /sponsor path: the handler, the fee checks, the funding controller and the paymaster it
    // calls, the restore fence the route wrapper checks, and the wrapper's own answers.
    const backend = join(import.meta.dir, '../../services/backend/src');
    const files = ['services/recovery/sponsor.ts', 'services/recovery/fees.ts', 'services/sponsor/funding.ts', 'services/sponsor/paymaster.ts', 'storage/restore-fence.ts'];
    const codes = new Set<string>();
    for (const file of files) {
      const source = readFileSync(join(backend, file), 'utf8');
      for (const match of source.matchAll(/HttpError\(\d{3}, *['`]([A-Z][A-Z0-9_]*)/g)) codes.add(match[1]!);
    }
    // The decoder the backend shares with the SDK: its codes come back as 400s.
    const decoder = readFileSync(join(import.meta.dir, '../src/paymaster.ts'), 'utf8');
    for (const match of decoder.matchAll(/OutsideExecutionError\(\s*'([A-Z][A-Z0-9_]*)'/g)) codes.add(match[1]!);
    codes.delete('NOT_OUTSIDE_EXECUTION'); // paymasterInvoke's own: /sponsor builds the call itself
    for (const expected of ['BAD_CALLDATA', 'BAD_OUTSIDE_WINDOW', 'PAYMASTER_CALLER_MUST_BE_ANY']) expect(codes.has(expected)).toBe(true);
    // The route wrapper answers its own codes as `{ error: 'X' }` and through describeError.
    const app = readFileSync(join(backend, 'services/api/app.ts'), 'utf8');
    for (const match of app.matchAll(/error: '([A-Z][A-Z0-9_]*)'/g)) codes.add(match[1]!);
    expect(codes.size).toBeGreaterThan(25);
    for (const expected of ['REVERTED', 'SIGNED_FEE_BOUNDS_REQUIRED', 'RELAYER_BUSY', 'RELAYER_UNFUNDED', 'RELAYER_VALIDATION_FAILED', 'RATE_LIMITED', 'RPC_ERROR', 'UPSTREAM_UNAVAILABLE', 'FUNDING_CAP', 'PAYMASTER_SUBMISSION_UNCERTAIN']) expect(codes.has(expected)).toBe(true);
    // Account upgrades, which the keychain sends to the wallet routes.
    const upgrades = readFileSync(join(backend, 'services/recovery/upgrade.ts'), 'utf8');
    for (const match of upgrades.matchAll(/HttpError\(\d{3}, *'([A-Z][A-Z0-9_]*)/g)) codes.add(match[1]!);
    expect(codes.has('UPGRADE_NOT_READY')).toBe(true);
    const missing = [...codes].filter((code) => !(code in SPONSOR_ERRORS));
    expect(missing).toEqual([]);
  });
});
