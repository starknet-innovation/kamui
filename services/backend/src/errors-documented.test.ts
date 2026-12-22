// docs/reference/errors.md is the list of codes an app or the keychain can receive. This test
// keeps it true in both directions: every code the backend source can answer is on the page,
// and every backend code the page lists exists in the source (API_UNAVAILABLE once did not).
import { expect, test } from 'bun:test';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

const SRC = import.meta.dir;
const DOC = join(SRC, '../../../docs/reference/errors.md');

function* sources(dir: string): Generator<string> {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) yield* sources(path);
    else if (name.endsWith('.ts') && !name.endsWith('.test.ts')) yield path;
  }
}

/** The signed-payload decoder shared with the SDK; sponsor/paymaster.ts answers its codes as 400s. */
const DECODER = join(SRC, '../../../sdk/src/paymaster.ts');
function decoderCodes(): string[] {
  const thrown = readFileSync(DECODER, 'utf8').matchAll(/OutsideExecutionError\(\s*'([A-Z][A-Z0-9_]+)'/g);
  // NOT_OUTSIDE_EXECUTION is the SDK helper's own: the backend builds the call itself.
  return [...thrown].map((m) => m[1]!).filter((code) => code !== 'NOT_OUTSIDE_EXECUTION');
}

/** Every code the backend can put in a `{ error }` body or a job status, from the source text. */
export function backendErrorCodes(): Map<string, Set<string>> {
  const codes = new Map<string, Set<string>>(decoderCodes().map((code) => [code, new Set(['sdk/src/paymaster.ts'])]));
  const add = (code: string, file: string) => {
    if (!codes.has(code)) codes.set(code, new Set());
    codes.get(code)!.add(file.slice(SRC.length + 1));
  };
  for (const file of sources(SRC)) {
    const text = readFileSync(file, 'utf8');
    // new HttpError(400, 'CODE'), HttpError(status, `CODE: ...`), super(400, 'CODE') in a subclass, bad('CODE').
    for (const m of text.matchAll(/(?:HttpError|super)\([^,]+, *['`]([A-Z][A-Z0-9_]+)/g)) add(m[1]!, file);
    for (const m of text.matchAll(/\bbad\('([A-Z][A-Z0-9_]+)'\)/g)) add(m[1]!, file);
    // A line that builds an HttpError out of a list of names (['BAD_JWT', ...].includes(code)): every name in the list.
    for (const line of text.split('\n')) {
      if (!line.includes('HttpError(')) continue;
      for (const list of line.matchAll(/\[((?:'[A-Z][A-Z0-9_]+'(?:, *)?)+)\]\.includes\(/g)) for (const m of list[1]!.matchAll(/'([A-Z][A-Z0-9_]+)'/g)) add(m[1]!, file);
    }
    // Recovery job statuses carry their own code and HTTP status.
    for (const m of text.matchAll(/error: '([A-Z][A-Z0-9_]+)', httpStatus:/g)) add(m[1]!, file);
    // The route wrapper's answers and describeError's codes.
    if (file.endsWith('services/api/app.ts')) for (const m of text.matchAll(/error: '([A-Z][A-Z0-9_]+)'/g)) add(m[1]!, file);
  }
  return codes;
}

/** Codes the page lists as its own that the backend does not produce: the SDK's and the wallet connector's. */
const SDK_CODES = new Set(['NETWORK', 'HTTP_ERROR', 'NO_TRANSACTION_HASH', 'NOT_CONNECTED', 'OUT_OF_SCOPE', 'SESSION_EXHAUSTED', 'UNSUPPORTED']);

test('every code the backend can answer is in docs/reference/errors.md', () => {
  const doc = readFileSync(DOC, 'utf8');
  const codes = backendErrorCodes();
  expect(codes.size).toBeGreaterThan(80);
  const missing = [...codes].filter(([code]) => !new RegExp('`' + code + '[`:]').test(doc)).map(([code, files]) => `${code} (${[...files].join(', ')})`);
  expect(missing).toEqual([]);
});

test('every backend code docs/reference/errors.md lists exists in the source', () => {
  const doc = readFileSync(DOC, 'utf8');
  const codes = backendErrorCodes();
  // The first cell of a table row, when it is a code: `CODE`, `CODE: <reason>`, or several codes.
  const listed = new Set<string>();
  // The integrator's sponsor-route errors have their own SDK test.
  const backendAndSdkDocs = doc.replace(/^### Your own route\n[\s\S]*?(?=^#{1,3} )/m, '');
  for (const line of backendAndSdkDocs.split('\n')) {
    const m = /^\| ((?:`[A-Z][A-Z0-9_]+(?:: [^`]*)?`(?:, )?)+) *\|/.exec(line);
    if (!m) continue;
    for (const code of m[1]!.matchAll(/`([A-Z][A-Z0-9_]+)/g)) listed.add(code[1]!);
  }
  expect(listed.size).toBeGreaterThan(80);
  const unknown = [...listed].filter((code) => !codes.has(code) && !SDK_CODES.has(code));
  expect(unknown).toEqual([]);
});
