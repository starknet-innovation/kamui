// One result for all the checks of a pull request (.github/workflows/pull-request-checks.yml).
//
// The workflows here skip by path, and GitHub leaves a required check pending forever when its
// workflow never starts. So a branch rule can require only a check that always runs: this one. It
// works out from each workflow's `pull_request.paths` which ones this pull request must start, waits
// for them, and passes only if every one of them succeeded. A workflow that should have started and
// did not is a failure, not a pass.
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const DIRECTORY = '.github/workflows';
const SELF = `${DIRECTORY}/pull-request-checks.yml`;

export type Run = { id: number; path: string; status: string; conclusion: string | null; html_url: string };
export type Verdict = { state: 'passed' | 'failed' | 'waiting'; missing: string[]; running: string[]; failed: Run[] };

/** A GitHub path filter as a regular expression. Refuses the syntax that no workflow here uses. */
export function pathPattern(glob: string): RegExp {
  if (/[?+[\]\\]/.test(glob)) throw new Error(`Unsupported path filter: ${glob}`);
  const source = glob.replace(/\*\*\/|\*\*|\*|[.^$(){}|]/g, (token) => {
    if (token === '**/') return '(?:.*/)?';
    if (token === '**') return '.*';
    if (token === '*') return '[^/]*';
    return `\\${token}`;
  });
  return new RegExp(`^${source}$`);
}

/** Whether a changed file starts the workflow: for each file, the last pattern that matches it decides. */
export function matchesPaths(paths: string[], files: string[]): boolean {
  const rules = paths.map((path) => ({
    include: !path.startsWith('!'),
    pattern: pathPattern(path.replace(/^!/, '')),
  }));
  return files.some((file) => rules.findLast((rule) => rule.pattern.test(file))?.include ?? false);
}

/** Whether this workflow file must start for a pull request that changes `files`. */
export function startsFor(yaml: string, files: string[]): boolean {
  const { on } = Bun.YAML.parse(yaml) as { on: unknown };
  if (typeof on === 'string') return on === 'pull_request';
  if (Array.isArray(on)) return on.includes('pull_request');
  if (!on || typeof on !== 'object' || !('pull_request' in on)) return false;
  const filter = (on.pull_request ?? {}) as Record<string, unknown>;
  const unknown = Object.keys(filter).filter((key) => key !== 'paths');
  if (unknown.length) throw new Error(`Unsupported pull_request filter: ${unknown.join(', ')}`);
  return filter.paths ? matchesPaths(filter.paths as string[], files) : true;
}

/**
 * Judges every run of the commit, those that were not expected included. GitHub lists runs by commit,
 * so a second pull request with the same head has its runs here too, and nothing tells them apart.
 * They must all succeed: a pass of one never hides a failure of the other. Only a cancelled run is
 * ignored, once a newer one of the same workflow exists.
 */
export function judge(expected: string[], runs: Run[]): Verdict {
  const all = runs.filter(
    (run) =>
      run.path !== SELF &&
      !(run.conclusion === 'cancelled' && runs.some((other) => other.path === run.path && other.id > run.id)),
  );
  const missing = expected.filter((path) => !all.some((run) => run.path === path));
  const running = all.filter((run) => run.status !== 'completed').map((run) => run.path);
  const failed = all.filter((run) => run.status === 'completed' && run.conclusion !== 'success');
  if (failed.length) return { state: 'failed', missing, running, failed };
  return { state: missing.length || running.length ? 'waiting' : 'passed', missing, running, failed };
}

async function pullRequestRuns(): Promise<Run[]> {
  const { GITHUB_API_URL, GITHUB_REPOSITORY, GH_TOKEN, HEAD_SHA } = process.env;
  const url = `${GITHUB_API_URL}/repos/${GITHUB_REPOSITORY}/actions/runs?event=pull_request&head_sha=${HEAD_SHA}&per_page=100`;
  const response = await fetch(url, { headers: { authorization: `Bearer ${GH_TOKEN}` } });
  if (!response.ok) throw new Error(`GitHub answered ${response.status} when listing the runs`);
  return ((await response.json()) as { workflow_runs: Run[] }).workflow_runs;
}

/** GitHub now and then fails one request: that is no verdict, the next round asks again. */
async function currentVerdict(expected: string[]): Promise<Verdict> {
  try {
    return judge(expected, await pullRequestRuns());
  } catch (error) {
    console.log(`::warning::${error instanceof Error ? error.message : error}`);
    return { state: 'waiting', missing: [], running: ['(unknown)'], failed: [] };
  }
}

async function main() {
  // HEAD is the merge commit GitHub made for the pull request, its parents are the base and the head.
  // Three dots, as GitHub does for its path filters: from where the branch started to its head.
  const files = execFileSync('git', ['diff', '--name-only', '-z', 'HEAD^1...HEAD^2'], { encoding: 'utf8' })
    .split('\0')
    .filter(Boolean);
  const expected = readdirSync(DIRECTORY)
    .filter((name) => /\.ya?ml$/.test(name))
    .map((name) => join(DIRECTORY, name))
    .filter((path) => path !== SELF && startsFor(readFileSync(path, 'utf8'), files));
  console.log(`${files.length} changed files. Expected: ${expected.join(', ') || 'no other workflow'}`);

  const started = Date.now();
  const minutes = () => (Date.now() - started) / 60_000;
  // Also gives a run that this script did not expect the time to appear.
  await Bun.sleep(20_000);
  for (;;) {
    const verdict = await currentVerdict(expected);
    if (verdict.state === 'passed') return console.log('Every check that applies passed.');
    if (verdict.state === 'failed') {
      for (const run of verdict.failed) console.log(`::error::${run.path}: ${run.conclusion} (${run.html_url})`);
      console.log('Once they pass, re-run this job too.');
      process.exit(1);
    }
    if (verdict.missing.length && minutes() > 5) {
      console.log(`::error::Never started: ${verdict.missing.join(', ')}`);
      process.exit(1);
    }
    console.log(`Waiting for ${[...verdict.missing, ...verdict.running].join(', ')}`);
    await Bun.sleep(15_000);
  }
}

if (import.meta.main) await main();
