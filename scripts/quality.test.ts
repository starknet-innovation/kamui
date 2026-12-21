import { expect, test } from 'bun:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

function fixture(
  run: (
    write: (name: string, value: string) => void,
    check: (status: number) => string,
    git: (...args: string[]) => void,
    cwd: string,
  ) => void,
) {
  const cwd = mkdtempSync(join(tmpdir(), 'kamui-quality-test-'));
  const git = (...args: string[]) => execFileSync('git', args, { cwd });
  const write = (name: string, value: string) => writeFileSync(join(cwd, name), value);
  const check = (status: number) => {
    const result = spawnSync(process.execPath, [join(import.meta.dir, 'quality.ts'), 'HEAD'], {
      cwd,
      encoding: 'utf8',
    });
    expect(result.status, result.stderr).toBe(status);
    return result.stderr;
  };
  try {
    git('init', '-q');
    write('legacy.ts', complex('legacy', 22));
    write('clean.ts', 'export const x = 1;\n');
    git('add', '.');
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--no-gpg-sign', '-qm', 'Fixture');
    run(write, check, git, cwd);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

function complex(name: string, score: number) {
  return `function ${name}() { ${'if (a) return; '.repeat(score)}}\n`;
}

test('allow unrelated edits and improvements, reject higher or new complexity', () => {
  fixture((write, check) => {
    write('legacy.ts', '// λ\n' + complex('legacy', 22));
    check(0);
    write('legacy.ts', complex('legacy', 21));
    check(0);
    write('legacy.ts', complex('legacy', 23));
    expect(check(1)).toContain('legacy has cognitive complexity 23');
    write('legacy.ts', complex('other', 21));
    expect(check(1)).toContain('other has cognitive complexity 21');
  });
});

test('enforce formatting on adopted and new files, including untracked paths with spaces', () => {
  fixture((write, check) => {
    write('new file.ts', 'const a=1;');
    write('clean.ts', 'export const x=2;');
    const errors = check(1);
    expect(errors).toContain('new file.ts:');
    expect(errors).toContain('clean.ts:');
    write('new file.ts', 'const a = 1;\n');
    write('clean.ts', 'export const x = 2;\n');
    check(0);
    write('new file.ts', complex('newFunction', 21));
    expect(check(1)).toContain('newFunction has cognitive complexity 21');
  });
});

test('a moved file is judged against its previous path', () => {
  fixture((write, check, git, cwd) => {
    // An unformatted legacy file with complexity 22, committed, then moved with git mv.
    write('legacy.ts', `// legacy\nconst  spaced=1;\n${complex('legacy', 22)}`);
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--no-gpg-sign', '-qam', 'Legacy');
    mkdirSync(join(cwd, 'moved'));
    git('mv', 'legacy.ts', 'moved/legacy.ts');
    check(0);
    write('moved/legacy.ts', `// legacy\nconst  spaced=1;\n${complex('legacy', 23)}`);
    expect(check(1)).toContain('moved/legacy.ts:3 legacy has cognitive complexity 23');
  });
});
