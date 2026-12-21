// Check both versions with the same pinned Biome config. An unrelated edit need not
// reformat an entire legacy file or simplify functions outside the change.
import { execFileSync, spawnSync } from 'node:child_process';
import { closeSync, constants, fstatSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';

const biome = join(import.meta.dir, '../node_modules/.bin/biome');
if (process.argv[2] === '--format') {
  const paths = process.argv.slice(3);
  if (!paths.length) throw new Error('Specify the files to format with bun run format <paths...>');
  execFileSync(biome, ['format', '--write', '--', ...paths], { stdio: 'inherit' });
  process.exit(0);
}

const git = (...args: string[]) => execFileSync('git', args, { encoding: 'utf8' });
const base = git('merge-base', process.argv[2] ?? 'origin/main', 'HEAD').trim();
const patterns = ['*.ts', '*.tsx'];
// Follow renames: a moved file is judged against its own previous version at the old path.
const changed = git(
  'diff',
  '--name-status',
  '-z',
  '--find-renames',
  '--diff-filter=AMRT',
  base,
  '--',
  ...patterns,
).split('\0');
// Path now -> path at the base (undefined for a new file).
const files = new Map<string, string | undefined>();
for (let i = 0; i < changed.length - 1; ) {
  const status = changed[i]!;
  if (status.startsWith('R')) {
    files.set(changed[i + 2]!, changed[i + 1]!);
    i += 3;
  } else {
    files.set(changed[i + 1]!, status === 'M' ? changed[i + 1]! : undefined);
    i += 2;
  }
}
for (const path of git('ls-files', '-z', '--others', '--exclude-standard', '--', ...patterns).split('\0')) {
  if (path) files.set(path, undefined);
}

type Diagnostic = {
  category: string;
  description: string;
  location: { path: { file: string }; span: [number, number]; sourceCode: string };
};

function check(directory: string, count: number): Diagnostic[] {
  const result = spawnSync(
    biome,
    [
      'check',
      '--config-path',
      join(import.meta.dir, '../biome.json'),
      '--max-diagnostics=none',
      '--reporter=json',
      directory,
    ],
    { encoding: 'utf8', maxBuffer: 128 * 1024 * 1024 },
  );
  if (result.error) throw result.error;
  if (!result.stdout || (result.status !== 0 && result.status !== 1)) throw new Error(result.stderr);
  const { summary, diagnostics } = JSON.parse(result.stdout);
  if (
    summary.unchanged !== count ||
    summary.skipped ||
    summary.diagnosticsNotPrinted ||
    (result.status && !diagnostics.length)
  ) {
    throw new Error(`Incomplete Biome check: ${JSON.stringify(summary)}\n${result.stderr}`);
  }
  return diagnostics;
}

// Biome reports UTF-8 byte offsets. Match by file and function, ignoring shifts in line numbers.
// Duplicate names and anonymous callbacks share a descending list of scores within that file.
function complexity(d: Diagnostic) {
  const score = d.description.match(/Excessive complexity of (\d+)/);
  if (!score) throw new Error(`Unexpected Biome diagnostic: ${d.description}`);
  const source = Buffer.from(d.location.sourceCode);
  const [start, end] = d.location.span;
  return {
    name: source.subarray(start, end).toString().trim(),
    score: Number(score[1]),
    line: source.subarray(0, start).toString().split('\n').length,
  };
}

function compare(path: string, before: Diagnostic[], after: Diagnostic[]) {
  const rule = 'lint/complexity/noExcessiveCognitiveComplexity';
  const scores = (items: Diagnostic[]) =>
    items
      .filter((d) => d.category === rule)
      .map(complexity)
      .sort((a, b) => b.score - a.score);
  const available = scores(before);
  for (const { name, score, line } of scores(after)) {
    const index = available.findIndex((old) => old.name === name && old.score >= score);
    if (index >= 0) available.splice(index, 1);
    else {
      console.error(`${path}:${line} ${name} has cognitive complexity ${score}. Reduce to 20 or the previous score.`);
      process.exitCode = 1;
    }
  }
  for (const d of after) {
    if (d.category === rule) continue;
    if (d.category === 'format' && before.some((old) => old.category === 'format')) continue;
    console.error(`${path}: ${d.category === 'format' ? 'Run bun run format on this file.' : d.description}`);
    process.exitCode = 1;
  }
}

// Inspect and read the same open file, even if the working tree changes mid-check.
function readSource(path: string) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!fstatSync(fd).isFile()) throw new Error(`Expected a regular file: ${path}`);
    return readFileSync(fd, 'utf8');
  } finally {
    closeSync(fd);
  }
}

if (files.size) {
  const dir = mkdtempSync(join(tmpdir(), 'kamui-quality-'));
  try {
    const snapshots = new Map<string, Diagnostic[]>();
    const pairs = [];
    for (const [path, previous] of files) {
      const snapshot = (contents: string) => {
        const name = `${snapshots.size}-${basename(path)}`;
        const diagnostics: Diagnostic[] = [];
        writeFileSync(join(dir, name), contents);
        snapshots.set(name, diagnostics);
        return diagnostics;
      };
      const before = previous ? snapshot(git('show', `${base}:${previous}`)) : [];
      pairs.push({ path, before, after: snapshot(readSource(path)) });
    }
    for (const d of check(dir, snapshots.size)) snapshots.get(basename(d.location.path.file))!.push(d);
    for (const { path, before, after } of pairs) compare(path, before, after);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
console.log(`Checked ${files.size} TypeScript file(s) against ${base.slice(0, 10)}.`);
