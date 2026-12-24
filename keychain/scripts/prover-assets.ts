// Install release binaries without consulting any other wallet implementation.
// Run: bun scripts/prover-assets.ts [--check | /path/to/snip-36-prover-wasm]
// It covers every manifest under prover/, and imports no package: images.yml runs it before any
// install. A path to an upstream checkout can only
// supply the release that checkout holds, so install the others first.
import { createHash } from 'node:crypto';
import { mkdir, readdir, rename, rm } from 'node:fs/promises';
import { dirname } from 'node:path';

type Identity = { bytes: number; sha256: string };
type Manifest = { repository: string; commit: string; release: string; files: Record<string, Identity> };

const argument = process.argv[2];
const matches = (data: Uint8Array, identity: Identity) =>
  data.length === identity.bytes && createHash('sha256').update(data).digest('hex') === identity.sha256;

/** One Wasm module from the release, never reading more than the pinned size. */
async function download(manifest: Manifest, path: string, limit: number): Promise<Uint8Array> {
  const name = path.includes('browser_virtual_os')
    ? 'executor.wasm'
    : path === 'threaded-prover.wasm'
      ? path
      : 'prover.wasm';
  const response = await fetch(`${manifest.repository}/releases/download/${manifest.release}/${name}`, {
    credentials: 'omit',
    signal: AbortSignal.timeout(300_000),
  });
  if (!response.ok) throw new Error(`Release artifact unavailable: ${name}`);
  if (!response.body) throw new Error(`Empty release artifact: ${name}`);
  const reader = response.body.getReader();
  const data = new Uint8Array(limit);
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (size + value.length > limit) throw new Error(`Oversized release artifact: ${name}`);
      data.set(value, size);
      size += value.length;
    }
  } finally {
    await reader.cancel();
  }
  return data.subarray(0, size);
}

async function installFile(root: string, manifest: Manifest, path: string, identity: Identity): Promise<void> {
  const present = new Uint8Array(
    await Bun.file(`${root}/${path}`)
      .arrayBuffer()
      .catch(() => new ArrayBuffer(0)),
  );
  if (matches(present, identity)) return;
  if (!path.endsWith('.wasm') || argument === '--check')
    throw new Error(`Missing or changed pinned asset: ${manifest.release} ${path}; run scripts/prover-assets.ts`);
  const data = argument
    ? new Uint8Array(await Bun.file(`${argument}/web/${path}`).arrayBuffer())
    : await download(manifest, path, identity.bytes);
  if (!matches(data, identity)) throw new Error(`Artifact identity mismatch: ${manifest.release} ${path}`);
  await mkdir(dirname(`${root}/${path}`), { recursive: true });
  const temp = `${root}/${path}.tmp`;
  try {
    await Bun.write(temp, data);
    await rename(temp, `${root}/${path}`);
  } finally {
    await rm(temp, { force: true });
  }
}

const base = `${import.meta.dir}/../prover`;
const manifests = (await readdir(base, { recursive: true }))
  .filter((path) => /(^|\/)manifest\.json$/.test(path))
  .sort();
if (!manifests.length) throw new Error('No prover manifest found');
for (const file of manifests) {
  const root = dirname(`${base}/${file}`);
  const manifest: Manifest = await Bun.file(`${root}/manifest.json`).json();
  for (const [path, identity] of Object.entries(manifest.files)) await installFile(root, manifest, path, identity);
  console.log(`Verified SNIP-36 ${manifest.release} assets (${manifest.commit}).`);
}
