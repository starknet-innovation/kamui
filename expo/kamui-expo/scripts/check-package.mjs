// Packs the package the way `npm publish` would and builds the example app with the tarball, so a
// missing file, a broken `exports` map or a wrong peer range fails here and not in someone's app.
// Run from expo/kamui-expo/: node scripts/check-package.mjs [dir]   (needs npm and the network)
// With a directory, the checked tarball is left there: that is the file the release publishes.
//
// Checks, in order: the tarball's file list; that npm installs it next to the example's own
// dependencies; that the server entry point runs in plain Node; the example's types; Metro
// bundles for iOS and Android; and that the config plugin writes the domain in both projects.
import { execFileSync } from 'node:child_process';
import {
  copyFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const source = join(dirname(fileURLToPath(import.meta.url)), '..');
const example = join(source, '../example');
const manifest = JSON.parse(readFileSync(join(source, 'package.json'), 'utf8'));
const work = mkdtempSync(join(tmpdir(), 'kamui-expo-package-'));
const app = join(work, 'app');
const run = (command, args, cwd = app) => {
  try {
    return execFileSync(command, args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'inherit'],
      env: { ...process.env, EXPO_NO_TELEMETRY: '1', CI: '1' },
    });
  } catch (error) {
    if (error.stdout) console.error(error.stdout);
    throw error;
  }
};
const contains = (dir, name, text) =>
  readdirSync(dir, { recursive: true })
    .filter((file) => file.endsWith(name))
    .some((file) => readFileSync(join(dir, file), 'utf8').includes(text));

try {
  // `npm pack` runs prepack, which builds dist/.
  const [packed] = JSON.parse(run('npm', ['pack', '--json', '--pack-destination', work], source));
  const files = packed.files.map((file) => file.path);
  const entryPoints = Object.values(manifest.exports).flatMap((entry) =>
    typeof entry === 'string' ? [entry] : Object.values(entry),
  );
  const loose = ['package.json', 'README.md', 'LICENSE', 'CHANGELOG.md', 'app.plugin.cjs'];
  for (const needed of [...loose, ...entryPoints.map((file) => file.replace(/^\.\//, ''))]) {
    if (!files.includes(needed)) throw new Error(`the tarball is missing ${needed}`);
  }
  const stray = files.filter((file) => !loose.includes(file) && !/^dist\/.*\.(js|d\.ts)$/.test(file));
  if (stray.length) throw new Error(`the tarball has files it should not: ${stray.join(', ')}`);
  console.log(`packed ${packed.filename}: ${files.length} files, ${packed.size} bytes`);

  for (const file of ['app.config.ts', 'tsconfig.json', 'src', 'server']) {
    cpSync(join(example, file), join(app, file), { recursive: true });
  }
  const scratch = JSON.parse(readFileSync(join(example, 'package.json'), 'utf8'));
  scratch.dependencies[manifest.name] = `file:${join(work, packed.filename)}`;
  writeFileSync(join(app, 'package.json'), JSON.stringify(scratch, null, 2));
  run('npm', ['install', '--no-audit', '--no-fund', '--ignore-scripts', '--loglevel=error']);
  console.log('npm installs it with the example');

  writeFileSync(
    join(app, 'server.mjs'),
    `import { kamuiAppPages } from '${manifest.name}/server';
const pages = kamuiAppPages({ keychainUrl: 'https://sepolia.kamui.page', appName: 'x', ios: { appId: 'T.x' } });
const file = pages(new Request('https://mygame.example/.well-known/apple-app-site-association'));
if ((await file.json()).webcredentials.apps[0] !== 'T.x') throw new Error('unexpected association file');
if (pages(new Request('https://mygame.example/other')) !== null) throw new Error('answered an address that is not its own');
`,
  );
  run('node', ['server.mjs']);
  console.log(`the server entry point works in Node ${process.version}`);

  run('npx', ['--no-install', 'tsc', '--noEmit']);
  run('npx', ['--no-install', 'expo', 'export', '--platform', 'ios', '--platform', 'android', '--output-dir', 'dist']);
  console.log('the example type-checks and bundles for iOS and Android');

  run('npx', ['--no-install', 'expo', 'prebuild', '--no-install']);
  const manifestXml = readFileSync(join(app, 'android/app/src/main/AndroidManifest.xml'), 'utf8');
  if (!manifestXml.includes('android:host="mygame.example" android:path="/kamui/return"')) {
    throw new Error('the plugin did not write the return address in the Android manifest');
  }
  if (!contains(join(app, 'ios'), '.entitlements', 'webcredentials:mygame.example')) {
    throw new Error('the plugin did not write the domain in the iOS entitlements');
  }
  console.log('the config plugin ties both native projects to the domain');

  if (process.argv[2]) {
    const out = resolve(process.argv[2]);
    mkdirSync(out, { recursive: true });
    copyFileSync(join(work, packed.filename), join(out, packed.filename));
    console.log(`kept ${join(out, packed.filename)}`);
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}
