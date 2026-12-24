// Opt-in measurement for issue #44, step 1a: does the pinned browser prover run in Chrome on a
// real Android phone? Uses the PUBLIC upstream capture (as prover-runtime.spec.ts does), never a
// JWT, a pepper or a key.
//
// Needs: one Android phone on USB with USB debugging on and Chrome open; adb on PATH; the prover
// assets (`bun scripts/prover-assets.ts`); a pinned upstream checkout with web/demo-data/sample.json.
//   ANDROID_PROVER=1 SNIP36_SOURCE=/path/to/snip-36-prover-wasm \
//     ./node_modules/.bin/playwright test --project=chrome android-prover.spec.ts
//
// The phone reaches this machine's test keychain at http://localhost:5183 through `adb reverse`
// (localhost is a secure context, so Workers and WebAssembly behave as on HTTPS), and the test
// drives the phone's Chrome over its DevTools socket (`adb forward`). While the proof runs it
// samples Chrome's processes on the phone every few seconds. Results go to the test's output
// directory as android-prover-measurements.json, whether the proof finishes or not.
import { execFileSync } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { chromium, expect, test } from '@playwright/test';
import { V2_SEPOLIA_CONFIG } from '../../sdk/src/client-proving';
import { PROVER, PROVER_HEADER, PROVER_PATH } from './prover-fake';
import { PROVER_PROFILES } from '../src/proving';

/** Proves with the threaded module where the release has one. */
const { wasm, threads } = PROVER_PROFILES[PROVER];
const BUILD = threads ? { build: 'threads', expectedWasm: threads } : { build: 'standard', expectedWasm: wasm };

const PORT = 5183;
const CDP_PORT = 9223;
const adb = (...args: string[]) => execFileSync('adb', args, { encoding: 'utf8' }).trim();
const shell = (command: string) => adb('shell', command);

/** Chrome's processes on the phone: the largest single one (the renderer or a Worker's) and the total, in KB of RSS. */
function chromeMemory() {
  const lines = shell('ps -A -o RSS,NAME')
    .split('\n')
    .filter((line) => line.includes('com.android.chrome'));
  const sizes = lines.map((line) => Number(line.trim().split(/\s+/)[0])).filter(Number.isFinite);
  const available = Number(/MemAvailable:\s+(\d+)/.exec(shell('cat /proc/meminfo'))?.[1] ?? Number.NaN);
  return { largestKb: Math.max(0, ...sizes), totalKb: sizes.reduce((a, b) => a + b, 0), memAvailableKb: available };
}

test('the pinned prover proves a public capture in Chrome on a connected Android phone', async ({}, info) => {
  test.skip(
    info.project.name !== 'chrome' || !process.env.ANDROID_PROVER || !process.env.SNIP36_SOURCE,
    'Opt-in: needs an Android phone on USB and the public upstream capture.',
  );
  test.setTimeout(45 * 60_000);

  const devices = adb('devices')
    .split('\n')
    .slice(1)
    .filter((line) => /\tdevice$/.test(line));
  if (devices.length !== 1) throw new Error(`expected exactly one Android device on adb, found ${devices.length}`);
  const meminfo = shell('cat /proc/meminfo');
  const device = {
    manufacturer: shell('getprop ro.product.manufacturer'),
    model: shell('getprop ro.product.model'),
    android: shell('getprop ro.build.version.release'),
    soc: shell('getprop ro.soc.model') || shell('getprop ro.board.platform'),
    memTotalKb: Number(/MemTotal:\s+(\d+)/.exec(meminfo)?.[1]),
    chrome: /versionName=(\S+)/.exec(shell('dumpsys package com.android.chrome'))?.[1] ?? 'unknown',
  };

  adb('reverse', `tcp:${PORT}`, `tcp:${PORT}`);
  adb('forward', `tcp:${CDP_PORT}`, 'localabstract:chrome_devtools_remote');
  const fixture = await readFile(`${process.env.SNIP36_SOURCE}/web/demo-data/sample.json`, 'utf8');

  const browser = await chromium.connectOverCDP(`http://localhost:${CDP_PORT}`);
  const context = browser.contexts()[0]!;
  const page = await context.newPage();
  await page.route('**/public-runtime-fixture.json', (route) =>
    route.fulfill({ contentType: 'application/json', body: fixture }),
  );
  const events: string[] = [];
  page.on('crash', () => events.push(`${new Date().toISOString()} renderer crashed`));
  page.on('close', () => events.push(`${new Date().toISOString()} page closed`));
  page.on('console', (m) => {
    if (m.type() === 'error' || m.text().startsWith('Runtime phase'))
      events.push(`${new Date().toISOString()} ${m.text().slice(0, 160)}`);
  });

  await page.goto(`http://localhost:${PORT}/`);
  const browserInfo = await page.evaluate(() => ({
    userAgent: navigator.userAgent,
    mobileHint: (navigator as { userAgentData?: { mobile?: boolean } }).userAgentData?.mobile ?? null,
    deviceMemoryGb: (navigator as { deviceMemory?: number }).deviceMemory ?? null,
    hardwareConcurrency: navigator.hardwareConcurrency,
    memory64: WebAssembly.validate(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 5, 3, 1, 4, 1])),
    crossOriginIsolated,
  }));

  const samples: { atMs: number; largestKb: number; totalKb: number; memAvailableKb: number }[] = [];
  const started = Date.now();
  const sampler = setInterval(() => {
    try {
      samples.push({ atMs: Date.now() - started, ...chromeMemory() });
    } catch {
      /* the phone was busy; skip this sample */
    }
  }, 3_000);

  let result: Record<string, unknown> | undefined;
  let failure: string | undefined;
  try {
    if (!threads && !browserInfo.memory64)
      throw new Error('this Chrome has no WebAssembly memory64; the pinned prover cannot start');
    result = await page.evaluate(
      async ({ path, build }) => {
        const fixture = await (await fetch('/public-runtime-fixture.json')).json();
        const base = new URL(path, location.origin);
        const { PublicRunController } = await import(new URL('public-run-controller.mjs', base).href);
        const phases: { phase: string; atMs: number }[] = [];
        const t0 = performance.now();
        return await new Promise<Record<string, unknown>>((resolve, reject) => {
          const controller = new PublicRunController({
            workerFactory: (url: string) => new Worker(new URL(url, base), { type: 'module' }),
            save: async () => {},
            onStatus: (s: { kind: string; phase?: string; error?: unknown; message?: unknown }) => {
              if (s.kind === 'phase') {
                phases.push({ phase: String(s.phase), atMs: Math.round(performance.now() - t0) });
                console.log('Runtime phase:', s.phase);
              }
              if (s.kind === 'error' || s.kind === 'panic')
                reject(new Error('Public fixture Worker failed: ' + String(s.error ?? s.message).slice(0, 300)));
            },
            onComplete: (r: {
              proof: number[];
              output_preimage: string[];
              report: unknown;
              execution_report: unknown;
            }) =>
              resolve({
                wallMs: Math.round(performance.now() - t0),
                phases,
                proofHeader: r.proof
                  .slice(0, 35)
                  .map((v) => v.toString(16).padStart(2, '0'))
                  .join(''),
                proofBytes: r.proof.length,
                outputPreimage6: r.output_preimage[6],
                report: r.report,
                execution: r.execution_report,
              }),
          });
          controller.start(fixture.request, fixture.source, build);
        });
      },
      { path: PROVER_PATH, build: BUILD },
    );
  } catch (error) {
    failure = error instanceof Error ? error.message : String(error);
  } finally {
    clearInterval(sampler);
  }

  const peak = samples.reduce(
    (p, s) => ({
      largestKb: Math.max(p.largestKb, s.largestKb),
      totalKb: Math.max(p.totalKb, s.totalKb),
      minAvailableKb: Math.min(p.minAvailableKb, s.memAvailableKb),
    }),
    { largestKb: 0, totalKb: 0, minAvailableKb: Number.POSITIVE_INFINITY },
  );
  const report = {
    measuredAt: new Date().toISOString(),
    device,
    browser: browserInfo,
    outcome: failure ? 'failed' : 'proved',
    failure,
    wallMs: Date.now() - started,
    peak,
    events,
    result,
    samples,
  };
  const out = info.outputPath('android-prover-measurements.json');
  await mkdir(dirname(out), { recursive: true });
  await writeFile(out, JSON.stringify(report, null, 2));
  await info.attach('android-prover-measurements', {
    body: JSON.stringify(report, null, 2),
    contentType: 'application/json',
  });
  console.log(
    `android prover: ${report.outcome} on ${device.manufacturer} ${device.model} (Android ${device.android}, Chrome ${device.chrome}), ${Math.round(report.wallMs / 1000)} s, peak Chrome process ${Math.round(peak.largestKb / 1024)} MB`,
  );
  await page.close().catch(() => {});
  await browser.close().catch(() => {});

  expect(failure, failure).toBeUndefined();
  expect(result!.proofHeader).toBe(PROVER_HEADER);
  expect(result!.outputPreimage6).toBe(V2_SEPOLIA_CONFIG);
});
