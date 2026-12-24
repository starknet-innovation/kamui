// Copy a prover release into prover/<release>/ and write the manifest that pins it. Run once per
// new release, by a maintainer; prover-assets.ts then installs and checks the files everywhere.
// Run: bun scripts/prover-release.ts /path/to/snip-36-prover-wasm v2.1.0
//
// The checkout must be at the release's tag, with the release's Wasm modules in web/. Compare
// every hash this prints with the release's SHA256SUMS. The Wasm modules are only pinned here,
// never committed: .gitignore leaves them out.
import { createHash } from 'node:crypto';
import { mkdir, readdir } from 'node:fs/promises';
import { dirname } from 'node:path';

const [checkout, release] = process.argv.slice(2);
if (!checkout || !/^v\d+\.\d+\.\d+$/.test(release ?? ''))
  throw new Error('Usage: bun scripts/prover-release.ts CHECKOUT vX.Y.Z');
const FILES = [
  'public-run-controller.mjs',
  'public-execution-worker.mjs',
  'public-prover-worker.mjs',
  'prover-profile.mjs',
  'prover-builds.mjs',
  'sequencer-memory64.mjs',
  'threaded-prover.mjs',
  'prover-thread-worker.mjs',
  'anchored-rpc.mjs',
  'rpc-retry.mjs',
  'public-pipeline.mjs',
  'auth/browser_virtual_os.js',
  'auth/browser_virtual_os_bg.wasm',
  'sequencer-prover.wasm',
  'threaded-prover.wasm',
  'LICENSE',
  'THIRD_PARTY_NOTICES.md',
];
const root = `${import.meta.dir}/../prover/${release}`;
const files: Record<string, { bytes: number; sha256: string }> = {};
for (const path of FILES) {
  const data = new Uint8Array(
    await Bun.file(/\.(mjs|js|wasm)$/.test(path) ? `${checkout}/web/${path}` : `${checkout}/${path}`).arrayBuffer(),
  );
  files[path] = { bytes: data.length, sha256: createHash('sha256').update(data).digest('hex') };
  await mkdir(dirname(`${root}/${path}`), { recursive: true });
  await Bun.write(`${root}/${path}`, data);
}
// A module that starts importing another file would otherwise only fail in the browser.
for (const path of FILES.filter((name) => /\.m?js$/.test(name))) {
  for (const [, target] of (await Bun.file(`${root}/${path}`).text()).matchAll(
    /(?:from |import\(|new URL\(|Factory\()\s*["']\.\/([^"']+)["']/g,
  )) {
    if (!files[target!] && !files[`${dirname(path)}/${target}`])
      console.warn(`${path} names ${target}, which this release does not list`);
  }
}
const commit = (await Bun.$`git -C ${checkout} rev-parse HEAD`.text()).trim();
await Bun.write(
  `${root}/manifest.json`,
  `${JSON.stringify({ repository: 'https://github.com/starknet-innovation/snip-36-prover-wasm', commit, release, files }, null, 2)}\n`,
);
console.log(`Wrote ${(await readdir(root)).length} entries to prover/${release} from ${commit}.`);
console.log(
  'PROVER_PROFILES in src/proving.ts:',
  JSON.stringify({ wasm: files['sequencer-prover.wasm'], threads: files['threaded-prover.wasm'] }, null, 2),
);
