import { expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { judge, matchesPaths, pathPattern, type Run, startsFor } from './pull-request-checks.ts';

const run = (path: string, conclusion: string | null, id = 1): Run => ({
  id,
  path,
  status: conclusion === null ? 'in_progress' : 'completed',
  conclusion,
  html_url: '',
});

test('path filters read as GitHub reads them', () => {
  expect(matchesPaths(['**/*.ts'], ['a.ts'])).toBe(true);
  expect(matchesPaths(['**/*.ts'], ['a/b/c.ts'])).toBe(true);
  expect(matchesPaths(['sdk/**'], ['sdk/src/a.ts'])).toBe(true);
  expect(matchesPaths(['sdk/**'], ['old/sdk/a.ts'])).toBe(false);
  expect(matchesPaths(['bun.lock'], ['docs/bun.lock'])).toBe(false);
  // The last matching pattern decides, file by file.
  expect(matchesPaths(['sdk/**', '!**/*.md'], ['sdk/README.md'])).toBe(false);
  expect(matchesPaths(['sdk/**', '!**/*.md'], ['sdk/README.md', 'sdk/a.ts'])).toBe(true);
  expect(matchesPaths(['k/**', '!**/*.md', 'k/**/NOTICES.md'], ['k/p/NOTICES.md'])).toBe(true);
  expect(() => pathPattern('src/[ab].ts')).toThrow('Unsupported path filter');
});

test('triggers', () => {
  expect(startsFor('on: push', ['a'])).toBe(false);
  expect(startsFor('on: [push, pull_request]', ['a'])).toBe(true);
  expect(startsFor('on:\n  pull_request:\n', ['a'])).toBe(true);
  expect(startsFor('on:\n  pull_request:\n    paths: [b]\n', ['a'])).toBe(false);
  expect(() => startsFor('on:\n  pull_request:\n    branches: [main]\n', ['a'])).toThrow('Unsupported pull_request');
});

test('passes only when every expected workflow succeeded', () => {
  expect(judge([], []).state).toBe('passed');
  expect(judge(['a'], [run('a', 'success')]).state).toBe('passed');
  expect(judge(['a'], [])).toMatchObject({ state: 'waiting', missing: ['a'] });
  expect(judge(['a'], [run('a', null)])).toMatchObject({ state: 'waiting', running: ['a'] });
  for (const conclusion of ['failure', 'cancelled', 'timed_out', 'skipped']) {
    expect(judge(['a'], [run('a', conclusion)]).state).toBe('failed');
  }
  // One that was not expected counts as well.
  expect(judge(['a'], [run('a', 'success'), run('b', 'failure')]).state).toBe('failed');
  // The same commit in another pull request: neither result hides the other.
  expect(judge(['a'], [run('a', 'success', 2), run('a', 'failure', 1)]).state).toBe('failed');
  expect(judge(['a'], [run('a', 'success', 2), run('a', null, 1)]).state).toBe('waiting');
  // A cancelled run counts only when nothing newer replaced it.
  expect(judge(['a'], [run('a', 'cancelled', 2), run('a', 'success', 1)]).state).toBe('failed');
  expect(judge(['a'], [run('a', 'success', 2), run('a', 'cancelled', 1)]).state).toBe('passed');
});

test('every workflow in this repository can be read', () => {
  const directory = join(import.meta.dir, '../.github/workflows');
  const started = (file: string) =>
    readdirSync(directory).filter((name) => startsFor(readFileSync(join(directory, name), 'utf8'), [file]));
  expect(started('README.md')).toEqual(['pull-request-checks.yml']);
  expect(started('keychain/src/login.ts').sort()).toEqual([
    'images.yml',
    'keychain-tests.yml',
    'pull-request-checks.yml',
    'quality.yml',
  ]);
  expect(started('contracts/src/lib.cairo').sort()).toEqual([
    'contracts.yml',
    'pull-request-checks.yml',
    'unit-tests.yml',
  ]);
});
