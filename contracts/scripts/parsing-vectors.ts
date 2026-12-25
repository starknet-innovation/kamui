// Writes tests/test_parsing_vectors.cairo: token payloads with the identity the SDK reads from
// each, 0 where the SDK refuses. Where both take a payload they must read the same identity.
//   bun run parsing-vectors.ts
import { writeFileSync } from 'node:fs';
import { identity } from '../../sdk/src/address';
import { decodeIdToken } from '../../sdk/src/login';

const base = (iss: string, aud: string): [string, string][] => [
  ['iss', JSON.stringify(iss)],
  ['aud', aud],
  ['sub', '"1234567890123456789"'],
  ['iat', '1'],
  ['exp', '2'],
  ['nonce', '"0x1"'],
  ['at_hash', '"x"'],
  ['email_verified', 'true'],
];
const G = base('https://accounts.google.com', '"app"'),
  D = base('https://discord.com', '["app"]'),
  // As Facebook writes it.
  F = base('https://www.facebook.com', '"app"').map(([k, v]): [string, string] => [k, v.replaceAll('/', '\\/')]);
const write = (f: [string, string][]) => `{${f.map(([k, v]) => `"${k}":${v}`).join(',')}}`;
const accepted = new Set<string>([
  write(G),
  write(D),
  write([...G].reverse()),
  write([...D].reverse()),
  write(F),
  write([...F].reverse()),
]);
const cases = new Set<string>(accepted);
const values = [
  '""',
  '"app"',
  '"other"',
  '["app"]',
  '["app","other"]',
  '["app",]',
  '[]',
  '[["app"]]',
  '{"a":"b"}',
  '1',
  '-1',
  '1.5',
  '1e3',
  '01',
  'null',
  'true',
  '"a\\"b"',
  '"\\u0061pp"',
  '"ap\\/p"',
  '" app"',
  '"a,b"',
  '"a:b"',
  '"a}b"',
  '"0x01"',
  '"0X1"',
  '"1"',
  '"\\\\"',
];
for (const from of [G, D, F])
  for (let i = 0; i < from.length; i++) {
    const [name] = from[i]!;
    for (const v of values) {
      cases.add(write(from.map((f, j) => (j === i ? [name, v] : f))));
      // The same claim twice: before and after the real one.
      if (name !== 'at_hash' && name !== 'email_verified') {
        cases.add(write([[name, v], ...from]));
        cases.add(write([...from, [name, v]]));
      }
    }
    cases.add(write(from.filter((_, j) => j !== i)));
    for (const other of [
      name.toUpperCase(),
      ` ${name}`,
      `${name} `,
      `x\\"${name}`,
      `\\u00${name.charCodeAt(0).toString(16)}${name.slice(1)}`,
    ])
      cases.add(write(from.map((f, j) => (j === i ? [other, f[1]] : f))));
  }
for (const from of [G, D, F]) {
  const s = write(from);
  for (const x of [
    s.replaceAll(':', ': '),
    s.replaceAll(',', ', '),
    ` ${s}`,
    `${s} `,
    `${s}x`,
    s.slice(0, -1),
    `${s.slice(0, -1)},}`,
    `[${s}]`,
    `{"a":${s}}`,
    `${s.slice(0, -1)},"z":${s}}`,
    '{}',
    '',
    `${s}${s}`,
  ])
    cases.add(x);
}
const read = (json: string) => {
  try {
    return BigInt(identity(decodeIdToken(`h.${Buffer.from(json).toString('base64url')}.s`), '0x5'));
  } catch {
    return 0n;
  }
};
const rows = [...cases].map((json) => ({ json, id: read(json), must: accepted.has(json) }));
if (rows.some((r) => r.must && r.id === 0n)) throw new Error('the SDK refuses a normal token');
const lit = (s: string) => `"${s.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;
const PER = 40,
  tests: string[] = [];
for (let i = 0; i < rows.length; i += PER)
  tests.push(`#[test]
fn contract_and_sdk_read_the_same_identity_${i / PER}() {
    let at = parser();
${rows
  .slice(i, i + PER)
  .map((r) => `    check(at, ${lit(r.json)}, 0x${r.id.toString(16)}, ${r.must});`)
  .join('\n')}
}`);
writeFileSync(
  `${import.meta.dir}/../tests/test_parsing_vectors.cairo`,
  `//! Written by scripts/parsing-vectors.ts, ${rows.length} payloads. Do not edit by hand.
//! \`sdk\` is 0 where the SDK refuses the payload.
use starknet::ContractAddress;
use super::test_aud::{IParseSafeDispatcher, IParseSafeDispatcherTrait, parser};

/// Either side may refuse what the other takes. What both take must give one identity.
#[feature("safe_dispatcher")]
fn check(at: ContractAddress, json: ByteArray, sdk: felt252, must_accept: bool) {
    match (IParseSafeDispatcher { contract_address: at }).parse(json.clone()) {
        Ok(id) => assert!(sdk == 0 || id == sdk, "read differently: {}", json),
        Err(_) => assert!(!must_accept, "refused: {}", json),
    }
}

${tests.join('\n\n')}
`,
);
console.log(rows.length, 'payloads,', rows.filter((r) => r.id !== 0n).length, 'read by the SDK');
