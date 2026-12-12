// Writes tokens.css from Kamui tokens.json in a theme folder.
// Run: bun scripts/theme-build.ts [theme-folder] [--check]
// Default folder: keychain/theme. --check exits 1 if tokens.css differs from what tokens.json says.
import { renderTokens } from '../theme-config';
const args = process.argv.slice(2);
const check = args.includes('--check');
const dir = args.find((arg) => !arg.startsWith('--')) ?? `${import.meta.dir}/../theme`;
const css = renderTokens(await Bun.file(`${dir}/tokens.json`).json());
const target = Bun.file(`${dir}/tokens.css`);
if (check) {
  const current = (await target.exists()) ? await target.text() : '';
  if (current !== css) { console.error(`${dir}/tokens.css is not what tokens.json says; run bun scripts/theme-build.ts`); process.exit(1); }
  console.log(`${dir}/tokens.css matches tokens.json`);
} else {
  await Bun.write(target, css);
  console.log(`wrote ${dir}/tokens.css`);
}
