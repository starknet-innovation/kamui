// The Worker that takes the place of the pinned execution Worker (src/execution-worker.ts), in a
// real browser under the keychain's own policy. The execution itself needs a chain and is not run
// here: known-state.test.ts covers the reads, prover-runtime.spec.ts the pinned runtime.
import { expect, test } from '@playwright/test';
import { hasThreads, SEPOLIA_PROVER_RPC } from '../server-config';
import { PROVER_PROFILES } from '../src/proving';
import { CHAIN_ID, CLAIMS, installFakes, KEYCHAIN, newWorld } from './fakes';
import { PROVER, PROVER_PATH, useRealWorkers } from './prover-fake';

test('a sign-in starts its Workers early, and the controller gets them, told which public slots to expect', async ({
  page,
  context,
}) => {
  await installFakes(context, newWorld());
  await context.addInitScript(() => {
    const made: { path: string; messages: unknown[]; ended: boolean }[] = [];
    Object.assign(self, { made });
    self.Worker = class extends EventTarget {
      entry = { path: '', messages: [] as unknown[], ended: false };
      constructor(url: URL | string) {
        super();
        this.entry.path = new URL(url).pathname;
        made.push(this.entry);
      }
      postMessage(message: unknown) {
        this.entry.messages.push(message);
      }
      terminate() {
        this.entry.ended = true;
      }
    } as unknown as typeof Worker;
  });
  await context.route(`${KEYCHAIN}${PROVER_PATH}public-run-controller.mjs`, (route) =>
    route.fulfill({
      contentType: 'text/javascript',
      body: `export class PublicRunController {
        constructor(h) { this.h = h }
        start(request, source) {
          const before = self.made.length;
          const [execution, prover] = ['./public-execution-worker.mjs', './public-prover-worker.mjs'].map(this.h.workerFactory);
          self.started = { source, before, paths: [execution.entry.path, prover.entry.path] };
        }
        cancel() {}
      }`,
    }),
  );
  await page.goto('/');
  await page.getByRole('button', { name: 'Continue with Google' }).click();
  await page.waitForFunction(() => 'started' in self);
  type Made = { path: string; messages: Record<string, unknown>[]; ended: boolean };
  type Started = { source: Record<string, unknown>; before: number; paths: string[] };
  const read = () =>
    page.evaluate(() => {
      const { made, started } = self as unknown as { made: Made[]; started: Started };
      return { made, started };
    });
  const { made, started } = await read();
  const { source } = started;
  const threads = hasThreads(PROVER) && (await page.evaluate(() => crossOriginIsolated));
  const proverPath = threads ? '/prover-worker.js' : `${PROVER_PATH}public-prover-worker.mjs`;
  expect(started.paths).toEqual(['/execution-worker.js', proverPath]);
  // Only the pinned prover Worker is made when the controller asks for it.
  expect(started.before).toBe(threads ? 2 : 1);
  expect(made[0]!.messages).toEqual([{ load: PROVER_PATH }, { state: source, sender: '0x123' }]);
  if (threads)
    expect(made[1]!.messages).toEqual([
      { load: PROVER_PATH, expectedWasm: PROVER_PROFILES[PROVER].threads, threads: expect.any(Number) },
    ]);
  expect(Object.keys(source).sort()).toEqual(['block_id', 'endpoint', 'prover', 'reads']);
  expect(source.prover).toBe(PROVER_PATH);
  const reads = source.reads as { address: string; keys: string[] }[];
  // The registry address is the one the test server is configured with.
  expect(reads.map((r) => r.keys.length)).toEqual([25, 3]);
  expect(reads[0]!.address).toBe('0x456');
  expect(JSON.stringify(made)).not.toContain(CLAIMS.sub);
  // Cancelling ends the early Workers too.
  await page.getByRole('button', { name: 'Cancel' }).click();
  await expect.poll(async () => (await read()).made.slice(0, started.before).every((w) => w.ended)).toBe(true);
});

test('the Worker loads the pinned release under the page policy, and refuses a node of another chain', async ({
  page,
  context,
}) => {
  await installFakes(context, newWorld());
  await useRealWorkers(context);
  const methods: string[] = [];
  await context.route(SEPOLIA_PROVER_RPC, (route) => {
    const { id, method } = route.request().postDataJSON();
    methods.push(method);
    return route.fulfill({
      headers: { 'access-control-allow-origin': '*' },
      json: { jsonrpc: '2.0', id, result: '0x1' },
    });
  });
  await page.goto('/');
  const answer = await page.evaluate(
    ({ prover, endpoint }) =>
      new Promise<{ id: string; kind: string; error: string }>((resolve, reject) => {
        const worker = new Worker('/execution-worker.js', { type: 'module' });
        worker.onerror = (e) => reject(new Error(e.message));
        worker.onmessage = (e) => resolve(e.data);
        const source = { endpoint, block_id: { block_hash: '0x1' }, prover, reads: [] };
        worker.postMessage({ id: 'run', request: { transaction: { sender_address: '0x1' } }, source });
      }),
    { prover: PROVER_PATH, endpoint: SEPOLIA_PROVER_RPC },
  );
  expect(answer).toMatchObject({ id: 'run', kind: 'error', error: 'Error: RPC endpoint reports another chain' });
  expect(methods).toEqual(['starknet_chainId']);
});

test('what the Worker loaded early is used, and an early failure is tried again with the transaction', async ({
  page,
  context,
}) => {
  await installFakes(context, newWorld());
  await useRealWorkers(context);
  const methods: string[] = [];
  await context.route(SEPOLIA_PROVER_RPC, (route) => {
    const { id, method } = route.request().postDataJSON();
    methods.push(method);
    return route.fulfill({
      headers: { 'access-control-allow-origin': '*' },
      json: { jsonrpc: '2.0', id, result: '0x1' },
    });
  });
  const executor: string[] = [];
  page.on('request', (r) => {
    if (r.url().endsWith('browser_virtual_os_bg.wasm')) executor.push(r.url());
  });
  await page.goto('/');
  const answer = await page.evaluate(
    ({ prover, endpoint }) =>
      new Promise<{ id: string; kind: string; error: string }>((resolve, reject) => {
        const worker = new Worker('/execution-worker.js', { type: 'module' });
        worker.onerror = (e) => reject(new Error(e.message));
        worker.onmessage = (e) => resolve(e.data);
        const source = { endpoint, block_id: { block_hash: '0x1' }, prover, reads: [] };
        worker.postMessage({ load: prover });
        worker.postMessage({ state: source, sender: '0x1' });
        // Long enough for the early read to fail, which must not be told to anyone yet.
        setTimeout(
          () => worker.postMessage({ id: 'run', request: { transaction: { sender_address: '0x1' } }, source }),
          1000,
        );
      }),
    { prover: PROVER_PATH, endpoint: SEPOLIA_PROVER_RPC },
  );
  expect(answer).toMatchObject({ id: 'run', kind: 'error', error: 'Error: RPC endpoint reports another chain' });
  expect(methods).toEqual(['starknet_chainId', 'starknet_chainId']);
  expect(executor).toHaveLength(1);
});

test('the Worker waits for a node that does not have the newest block yet', async ({ page, context }) => {
  await installFakes(context, newWorld());
  await useRealWorkers(context);
  let blocks = 0;
  await context.route(SEPOLIA_PROVER_RPC, (route) => {
    const { id, method } = route.request().postDataJSON();
    const answer =
      method === 'starknet_chainId'
        ? { result: CHAIN_ID }
        : ++blocks < 3
          ? { error: { code: 24, message: 'Block not found' } }
          : { error: { code: 20, message: 'the third try' } };
    return route.fulfill({ headers: { 'access-control-allow-origin': '*' }, json: { jsonrpc: '2.0', id, ...answer } });
  });
  await page.goto('/');
  const answer = await page.evaluate(
    ({ prover, endpoint }) =>
      new Promise<{ error: string }>((resolve, reject) => {
        const worker = new Worker('/execution-worker.js', { type: 'module' });
        worker.onerror = (e) => reject(new Error(e.message));
        worker.onmessage = (e) => resolve(e.data);
        const source = { endpoint, block_id: { block_hash: '0x1' }, prover, reads: [] };
        worker.postMessage({ id: 'run', request: { transaction: { sender_address: '0x1' } }, source });
      }),
    { prover: PROVER_PATH, endpoint: SEPOLIA_PROVER_RPC },
  );
  expect(answer.error).toContain('the third try');
  expect(blocks).toBe(3);
});

test('the Workers are served uncached, with the page policy', async ({ request }) => {
  const page = await request.get('/');
  for (const path of ['/execution-worker.js', '/prover-worker.js']) {
    const worker = await request.get(path);
    expect(worker.headers()['content-type']).toBe('text/javascript');
    expect(worker.headers()['cache-control']).toBe('no-store');
    expect(worker.headers()['content-security-policy']).toBe(page.headers()['content-security-policy']!);
  }
});
