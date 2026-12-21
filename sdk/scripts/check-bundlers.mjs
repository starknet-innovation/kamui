// Builds a small Vite, Next.js and SvelteKit app against the packed SDK, so a package that plain
// Node and Bun load (scripts/check-package.mjs) but a bundler cannot resolve, tree-shake or
// prerender fails here and not in someone's app.
// Run from sdk/: node scripts/check-bundlers.mjs <dir with the .tgz from check-package.mjs>
// Needs npm and the network, and Node 22.17 or later (SvelteKit's minimum).
//
// Each app imports the SDK in browser code and in code run at build time, and the build-time
// code derives a public key from a fixed private key. The check reads that key back from the
// built output, so the SDK did not only resolve: it ran.
//   - Vite: a client build whose entry chunk is imported in Node, and an SSR build with the SDK
//     bundled in (ssr.noExternal), also imported.
//   - Next.js (App Router): a server component prerendered at build, and a client component.
//   - SvelteKit (adapter-static): a page prerendered at build, which also hydrates in the browser.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Exact versions, so a new release of a framework does not change what this check means.
const VERSIONS = {
  vite: '8.4.5',
  next: '16.5.3',
  react: '19.3.1',
  'react-dom': '19.3.1',
  '@sveltejs/kit': '3.5.3',
  '@sveltejs/adapter-static': '4.0.1',
  '@sveltejs/vite-plugin-svelte': '7.3.3',
  svelte: '5.63.0',
};
const PACKAGE = '@starknetfoundation/kamui-sdk';
// keyPairFromPrivateKey('0x1').publicKey, as in check-package.mjs.
const KEY = '0x1ef15c18599971b7beced415a40f0c7deacfd9b0d1819e03d723d8bc943cfca';

const sdk = join(dirname(fileURLToPath(import.meta.url)), '..');
const manifest = JSON.parse(readFileSync(join(sdk, 'package.json'), 'utf8'));
const dir = process.argv[2] && resolve(process.argv[2]);
if (!dir) throw new Error('usage: node scripts/check-bundlers.mjs <dir with the packed .tgz>');
const tarballs = readdirSync(dir).filter((f) => f.endsWith('.tgz'));
if (tarballs.length !== 1) throw new Error(`expected one .tgz in ${dir}, found ${tarballs.length}`);
const tarball = join(dir, tarballs[0]);

const work = mkdtempSync(join(tmpdir(), 'kamui-sdk-bundlers-'));
const env = { ...process.env, NEXT_TELEMETRY_DISABLED: '1', SVELTEKIT_TELEMETRY_DISABLED: '1' };
const run = (cmd, args, cwd) => {
  try {
    return execFileSync(cmd, args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (error) {
    if (error.stdout) console.error(error.stdout);
    if (error.stderr) console.error(error.stderr);
    throw error;
  }
};
const files = (root, entries) => {
  for (const [path, text] of Object.entries(entries)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
};
const app = (name, deps, entries) => {
  const root = join(work, name);
  files(root, { 'package.json': JSON.stringify({ name, private: true, type: 'module' }), ...entries });
  // No install scripts: the frameworks' native parts come as optional dependencies.
  run('npm', ['install', '--no-audit', '--no-fund', '--silent', '--ignore-scripts',
    tarball, `starknet@${manifest.devDependencies.starknet}`, ...deps.map((d) => `${d}@${VERSIONS[d]}`)], root);
  return root;
};
const expectKey = (where, text) => {
  if (!text.includes(KEY)) throw new Error(`${where}: the derived public key is not in the output`);
};

try {
  // Vite.
  const vite = app('vite-app', ['vite'], {
    'vite.config.js': `export default { build: { manifest: true, modulePreload: { polyfill: false } }, ssr: { noExternal: true } };`,
    'index.html': `<!doctype html><html><body><script type="module" src="/main.js"></script></body></html>`,
    'main.js': `import { beginConnect, keyPairFromPrivateKey } from '${PACKAGE}';
if (typeof beginConnect !== 'function') throw new Error('beginConnect is not a function');
globalThis.kamuiKey = keyPairFromPrivateKey('0x1').publicKey;`,
    'server.js': `import { keyPairFromPrivateKey } from '${PACKAGE}';
export const key = keyPairFromPrivateKey('0x1').publicKey;`,
  });
  run(join(vite, 'node_modules/.bin/vite'), ['build'], vite);
  const entry = JSON.parse(readFileSync(join(vite, 'dist/.vite/manifest.json'), 'utf8'))['index.html'].file;
  await import(pathToFileURL(join(vite, 'dist', entry)).href);
  expectKey('vite client build', String(globalThis.kamuiKey));
  run(join(vite, 'node_modules/.bin/vite'), ['build', '--ssr', 'server.js', '--outDir', 'dist-ssr'], vite);
  const bundled = readFileSync(join(vite, 'dist-ssr/server.js'), 'utf8');
  // An import of the package left in the output means Vite kept it external: the check below
  // would then test Node's resolution again, not the bundle. (The name also occurs as text.)
  if (/(?:from|import)\s*\(?\s*['"]@starknetfoundation\/kamui-sdk/.test(bundled)) throw new Error('vite ssr build: the SDK was left external, not bundled');
  expectKey('vite ssr build', (await import(pathToFileURL(join(vite, 'dist-ssr/server.js')).href)).key);
  console.log(`vite ${VERSIONS.vite}: client and SSR builds run the SDK`);

  // Next.js, App Router.
  const next = app('next-app', ['next', 'react', 'react-dom'], {
    'app/layout.jsx': `export default function RootLayout({ children }) { return <html><body>{children}</body></html>; }`,
    'app/page.jsx': `import { keyPairFromPrivateKey } from '${PACKAGE}';
import Connect from './connect';
export default function Page() { return <main><p id="key">{keyPairFromPrivateKey('0x1').publicKey}</p><Connect /></main>; }`,
    'app/connect.jsx': `'use client';
import { beginConnect, newKeyPair } from '${PACKAGE}';
export default function Connect() { return <button onClick={() => console.log(beginConnect, newKeyPair().publicKey)}>Connect</button>; }`,
  });
  run(join(next, 'node_modules/.bin/next'), ['build'], next);
  expectKey('next build', readFileSync(join(next, '.next/server/app/index.html'), 'utf8'));
  console.log(`next ${VERSIONS.next}: a server component prerenders with the SDK, a client component bundles it`);

  // SvelteKit, static adapter.
  const kit = app('sveltekit-app', ['vite', 'svelte', '@sveltejs/kit', '@sveltejs/adapter-static', '@sveltejs/vite-plugin-svelte'], {
    // SvelteKit 3 takes its options through the Vite plugin; svelte.config.js is refused.
    'vite.config.js': `import adapter from '@sveltejs/adapter-static';
import { sveltekit } from '@sveltejs/kit/vite';
export default { plugins: [sveltekit({ adapter: adapter() })] };`,
    'src/app.html': `<!doctype html><html><head>%sveltekit.head%</head><body>%sveltekit.body%</body></html>`,
    'src/routes/+layout.js': `export const prerender = true;`,
    'src/routes/+page.svelte': `<script>
  import { beginConnect, keyPairFromPrivateKey } from '${PACKAGE}';
  const key = keyPairFromPrivateKey('0x1').publicKey;
</script>
<p id="key">{key}</p>
<button onclick={() => console.log(beginConnect)}>Connect</button>`,
  });
  run(join(kit, 'node_modules/.bin/vite'), ['build'], kit);
  expectKey('sveltekit build', readFileSync(join(kit, 'build/index.html'), 'utf8'));
  console.log(`@sveltejs/kit ${VERSIONS['@sveltejs/kit']}: a page prerenders with the SDK and bundles it for the browser`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
