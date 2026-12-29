// The sponsor route example passes on how long to wait: the SDK reads it into `retryAfterMs`.
import { afterAll, afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const DENY = 'return false;';
const source = await Bun.file(new URL('../snippets/server/sponsor-route.ts', import.meta.url)).text();

// The example with its access check answering yes: a copy, because a route file may export
// nothing but its handlers (Next.js and SvelteKit refuse the build).
const copy = mkdtempSync(join(tmpdir(), 'kamui-route-'));
await Bun.write(join(copy, 'route.ts'), source.replace(DENY, 'return true;'));
const { POST } = (await import(join(copy, 'route.ts'))) as { POST: (request: Request) => Promise<Response> };
afterAll(() => rmSync(copy, { recursive: true }));

let fetched: ReturnType<typeof spyOn<typeof globalThis, 'fetch'>>;
beforeEach(() => {
  fetched = spyOn(globalThis, 'fetch');
});
afterEach(() => {
  fetched.mockRestore();
});

const send = () =>
  POST(
    new Request('https://game.example/api', {
      method: 'POST',
      body: JSON.stringify({ account: '0x1', calldata: ['0x2'] }),
    }),
  );

test('the route denies everyone as it stands, and exports only its handler', () => {
  expect(source.split(DENY)).toHaveLength(2);
  expect(new Bun.Transpiler({ loader: 'ts' }).scan(source).exports).toEqual(['POST']);
});

test('a refusal keeps its status, its code and its retry-after', async () => {
  fetched.mockResolvedValue(
    Response.json({ error: 'FUNDING_CAP' }, { status: 429, headers: { 'retry-after': '1800', 'x-other': 'no' } }),
  );
  const answer = await send();
  expect(answer.status).toBe(429);
  expect(answer.headers.get('retry-after')).toBe('1800');
  expect(answer.headers.get('x-other')).toBeNull();
  expect(await answer.json()).toEqual({ error: 'FUNDING_CAP' });
});

test('an answer without retry-after gets none', async () => {
  fetched.mockResolvedValue(Response.json({ transaction_hash: '0x3' }));
  expect((await send()).headers.has('retry-after')).toBe(false);
});
