// The Worker that takes the place of the pinned execution Worker (src/execution-worker.ts), in a
// real browser under the keychain's own policy. The execution itself needs a chain and is not run
// here: known-state.test.ts covers the reads, prover-runtime.spec.ts the pinned runtime.
import { expect, test } from '@playwright/test';
import { SEPOLIA_PROVER_RPC } from '../server-config';
import { CLAIMS, installFakes, KEYCHAIN, newWorld } from './fakes';
import { PROVER_PATH } from './prover-fake';

test('a sign-in runs the execution step in the keychain Worker, told which public slots to expect', async ({
  page,
  context,
}) => {
  await installFakes(context, newWorld());
  await context.route(`${KEYCHAIN}${PROVER_PATH}public-run-controller.mjs`, (route) =>
    route.fulfill({
      contentType: 'text/javascript',
      body: `export class PublicRunController {
        constructor(h) { this.h = h }
        start(request, source) {
          const Real = self.Worker, urls = [];
          self.Worker = class { constructor(url) { urls.push(new URL(url).pathname) } };
          this.h.workerFactory('./public-execution-worker.mjs');
          this.h.workerFactory('./public-prover-worker.mjs');
          self.Worker = Real;
          self.started = { urls, source };
        }
        cancel() {}
      }`,
    }),
  );
  await page.goto('/');
  await page.getByRole('button', { name: 'Continue with Google' }).click();
  await page.waitForFunction(() => 'started' in self);
  const { urls, source } = await page.evaluate(
    () => (self as unknown as { started: { urls: string[]; source: Record<string, unknown> } }).started,
  );
  expect(urls).toEqual(['/execution-worker.js', `${PROVER_PATH}public-prover-worker.mjs`]);
  expect(Object.keys(source).sort()).toEqual(['block_id', 'endpoint', 'prover', 'reads']);
  expect(source.prover).toBe(PROVER_PATH);
  const reads = source.reads as { address: string; keys: string[] }[];
  // The registry address is the one the test server is configured with.
  expect(reads.map((r) => r.keys.length)).toEqual([25, 3]);
  expect(reads[0]!.address).toBe('0x456');
  expect(JSON.stringify(source)).not.toContain(CLAIMS.sub);
});

test('the Worker loads the pinned release under the page policy, and refuses a node of another chain', async ({
  page,
  context,
}) => {
  await installFakes(context, newWorld());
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

test('the Worker is served uncached, with the page policy', async ({ request }) => {
  const [worker, page] = await Promise.all([request.get('/execution-worker.js'), request.get('/')]);
  expect(worker.headers()['content-type']).toBe('text/javascript');
  expect(worker.headers()['cache-control']).toBe('no-store');
  expect(worker.headers()['content-security-policy']).toBe(page.headers()['content-security-policy']!);
});
