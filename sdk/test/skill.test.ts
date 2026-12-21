// The skill for coding agents (skills/build-on-kamui/SKILL.md) quotes the SDK by name. This keeps
// it honest: every function it imports in a code block or cites as `name(...)` is one the SDK
// exports, and every sponsor error code it lists is one the backend can answer.
import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import * as sdk from '../src/index.js';
import * as starknetStart from '../src/starknet-start.js';

const root = join(import.meta.dir, '..', '..');
const skillDir = join(root, 'skills', 'build-on-kamui');
const skill = readFileSync(join(skillDir, 'SKILL.md'), 'utf8');
const exported = new Set([...Object.keys(sdk), ...Object.keys(starknetStart)]);

function* files(dir: string): Generator<string> {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) yield* files(path);
    else if (name.endsWith('.ts')) yield path;
  }
}

describe('skills/build-on-kamui', () => {
  test('has the frontmatter the Agent Skills format requires', () => {
    const frontmatter = skill.match(/^---\n([\s\S]*?)\n---\n/)?.[1] ?? '';
    const name = frontmatter.match(/^name:\s*(\S+)\s*$/m)?.[1];
    const description = frontmatter.match(/^description:\s*(.+)$/m)?.[1] ?? '';
    expect(name).toBe('build-on-kamui');
    expect(description.length).toBeGreaterThan(40);
    expect(description.length).toBeLessThanOrEqual(1024);
  });

  test('imports only names the SDK exports', () => {
    const imports = [
      ...skill.matchAll(/import \{([^}]+)\} from '@starknetfoundation\/kamui-sdk(?:\/starknet-start)?'/g),
    ].flatMap(([, names]) =>
      names
        .split(',')
        .map((n) => n.trim().replace(/^type /, ''))
        .filter(Boolean),
    );
    expect(imports.length).toBeGreaterThan(5);
    for (const name of imports)
      expect(exported.has(name), `${name} is imported by SKILL.md but not exported`).toBe(true);
  });

  test('cites only functions and classes the SDK exports', () => {
    const cited = new Set<string>();
    for (const [, name] of skill.matchAll(/`(?:new )?([A-Za-z][A-Za-z0-9]*)\(/g)) cited.add(name);
    for (const [, name] of skill.matchAll(/`\s*([a-z][A-Za-z0-9]*)\(/g)) cited.add(name);
    expect(cited.size).toBeGreaterThan(5);
    for (const name of cited) expect(exported.has(name), `${name} is cited by SKILL.md but not exported`).toBe(true);
  });

  test("lists sponsor error codes the backend or the docs' route answers", () => {
    const codes = [...skill.matchAll(/`([A-Z][A-Z0-9_]{3,})`/g)]
      .map(([, code]) => code)
      .filter((c) => c !== 'SCREAMING_CASE');
    expect(codes.length).toBeGreaterThan(8);
    // The backend's codes, and the docs' sponsor route's own (FORBIDDEN until isAllowed is written).
    const backend = [
      ...files(join(root, 'services', 'backend', 'src')),
      ...files(join(root, 'packages', 'shared', 'src')),
      join(root, 'docs', 'snippets', 'server', 'sponsor-route.ts'),
    ]
      .map((f) => readFileSync(f, 'utf8'))
      .join('\n');
    for (const code of codes)
      expect(backend.includes(code), `${code} is listed by SKILL.md but the backend never answers it`).toBe(true);
  });

  test('points at files that exist', () => {
    for (const [, file] of skill.matchAll(/`references\/([a-z-]+\.md)`/g)) {
      expect(() => statSync(join(skillDir, 'references', file))).not.toThrow();
    }
    for (const [, path] of skill.matchAll(/`docs\/snippets\/([a-z/-]+)`/g)) {
      expect(() => statSync(join(root, 'docs', 'snippets', path.replace(/\/$/, '')))).not.toThrow();
    }
  });
});
