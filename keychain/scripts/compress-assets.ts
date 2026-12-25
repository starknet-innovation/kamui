// Compresses the prover's Wasm at image build time: a first sign-in then downloads about a tenth.
// The server checks each copy against the pinned file at start and sends it to a browser that takes
// Brotli (server.ts). Without the copies it sends the files as they are.
// Run after prover-assets.ts: bun scripts/compress-assets.ts
import { readdir } from 'node:fs/promises';
import { promisify } from 'node:util';
import { brotliCompress, constants } from 'node:zlib';

const compress = promisify(brotliCompress);
const base = `${import.meta.dir}/../prover`;
for (const path of (await readdir(base, { recursive: true })).filter((name) => name.endsWith('.wasm')).sort()) {
  const data = await Bun.file(`${base}/${path}`).bytes();
  // Higher levels win a few percent more for minutes of build time.
  const packed = await compress(data, { params: { [constants.BROTLI_PARAM_QUALITY]: 9 } });
  await Bun.write(`${base}/${path}.br`, packed);
  console.log(`${path}: ${data.length} to ${packed.length} bytes`);
}
