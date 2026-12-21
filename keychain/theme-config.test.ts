import { describe, expect, test } from 'bun:test';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { loadTheme, pickTheme, renderTokens, themeNames } from './theme-config';

const bundled = `${import.meta.dir}/theme`;

describe('theme names', () => {
  test('auto plus every [data-theme] block, in order, once', () => {
    expect(themeNames(":root { --k-bg: #000; }\n[data-theme='dark'] { }\n[data-theme='light'] { }\n@media (x) { [data-theme='auto'] { } }\n[data-theme=\"light\"] { }")).toEqual(['auto', 'dark', 'light']);
    expect(themeNames('')).toEqual(['auto']);
  });
  test('ignores comments and strings and accepts whitespace and unquoted names', () => {
    expect(themeNames(`
      /* [data-theme='deleted'] {} */
      :root { --example: "[data-theme=example]"; }
      [ data-theme /* live */ = 'sepia' ] {}
      [data-theme=forest] {}
    `)).toEqual(['auto', 'sepia', 'forest']);
  });
  test('KAMUI_THEME must be one of them, else auto', () => {
    const names = ['auto', 'dark', 'light'];
    expect(pickTheme('light', names)).toBe('light');
    expect(pickTheme('dark', names)).toBe('dark');
    expect(pickTheme('sepia', names)).toBe('auto');
    expect(pickTheme('', names)).toBe('auto');
    expect(pickTheme(undefined, names)).toBe('auto');
  });
});

describe('theme folder', () => {
  test('the bundled theme loads with its two fonts and both themes', async () => {
    const theme = await loadTheme(bundled);
    expect(theme.themes).toEqual(['auto', 'dark', 'light']);
    expect([...theme.fonts.keys()]).toEqual(['/theme/fonts/inter.woff2', '/theme/fonts/jetbrains-mono.woff2']);
    for (const bytes of theme.fonts.values()) expect(bytes.length).toBeGreaterThan(1000);
    expect(theme.tokens).toContain('--k-bg:');
  });
  test('reads links within the theme folder and rejects nonregular assets', async () => {
    const dir = await mkdtemp(`${tmpdir()}/kamui-theme-`);
    try {
      await mkdir(`${dir}/assets/fonts`, { recursive: true });
      await writeFile(`${dir}/assets/default.css`, ':root {}');
      await writeFile(`${dir}/assets/font.woff2`, new Uint8Array([1, 2, 3]));
      await symlink('assets/default.css', `${dir}/tokens.css`);
      await symlink('assets/fonts', `${dir}/fonts`);
      await symlink('../font.woff2', `${dir}/assets/fonts/brand-sans.woff2`);
      const theme = await loadTheme(dir);
      expect(theme.tokens).toBe(':root {}');
      expect([...theme.fonts.get('/theme/fonts/brand-sans.woff2')!]).toEqual([1, 2, 3]);

      await mkdir(`${dir}/assets/fonts/directory.woff2`);
      await expect(loadTheme(dir)).rejects.toThrow('THEME_NOT_REGULAR_FILE');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  test('a mounted folder is read the same way; only safe woff2 names are served; tokens.css is required', async () => {
    const dir = await mkdtemp(`${tmpdir()}/kamui-theme-`);
    await writeFile(`${dir}/tokens.css`, ":root { --k-bg: #fff; }\n[data-theme='dark'] { }\n[data-theme='sepia'] { --k-bg: #f4ecd8; }\n");
    await mkdir(`${dir}/fonts`);
    await writeFile(`${dir}/fonts/brand-sans.woff2`, new Uint8Array([1, 2, 3]));
    await writeFile(`${dir}/fonts/Brand Serif.woff2`, new Uint8Array([1]));
    await writeFile(`${dir}/fonts/notes.txt`, 'x');
    await writeFile(`${dir}/fonts/.hidden.woff2`, new Uint8Array([1]));
    const theme = await loadTheme(dir);
    expect(theme.themes).toEqual(['auto', 'dark', 'sepia']);
    expect([...theme.fonts.keys()]).toEqual(['/theme/fonts/brand-sans.woff2']);
    expect(pickTheme('sepia', theme.themes)).toBe('sepia');
    const empty = await mkdtemp(`${tmpdir()}/kamui-theme-`);
    await expect(loadTheme(empty)).rejects.toThrow('THEME_TOKENS_MISSING');
    const noFonts = await mkdtemp(`${tmpdir()}/kamui-theme-`);
    await writeFile(`${noFonts}/tokens.css`, ':root { }');
    expect((await loadTheme(noFonts)).fonts.size).toBe(0);
  });
});

describe('tokens.json to tokens.css', () => {
  test('the bundled tokens.css is what tokens.json says (run bun scripts/theme-build.ts after editing the JSON)', async () => {
    const json = await Bun.file(`${bundled}/tokens.json`).json();
    expect(await Bun.file(`${bundled}/tokens.css`).text()).toBe(renderTokens(json));
  });
  test('types, aliases, palettes, the base, auto and reduced motion', () => {
    const css = renderTokens({
      $extensions: { kamui: { fonts: [{ family: 'Brand Sans', file: 'brand-sans.woff2', weights: '400 700' }] } },
      palette: { $extensions: { kamui: { css: false } }, blue: { $type: 'color', $value: '#0000ff' } },
      night: {
        $extensions: { kamui: { base: true, colorScheme: 'dark' } },
        bg: { $type: 'color', $value: '{palette.blue}', $description: 'Page' },
        accent: { $type: 'color', $value: '#ff0000' },
        gradient: { $type: 'gradient', $value: [{ color: '{night.accent}', position: 0 }, { color: '#00ff00', position: 1 }] },
        font: { $type: 'fontFamily', $value: ['Brand Sans', 'sans-serif'] },
        weight: { $type: 'fontWeight', $value: 600 },
        radius: { $type: 'dimension', $value: { value: 12, unit: 'px' } },
        shadow: { $type: 'shadow', $value: { offsetX: '0px', offsetY: '2px', blur: '8px', spread: '0px', color: '{palette.blue}' } },
        dur: { $type: 'duration', $value: { value: 0.2, unit: 's' } },
        ease: { $type: 'cubicBezier', $value: [0, 0, 1, 1] },
        opacity: { $type: 'number', $value: 0.5 },
        backdrop: { $type: 'css', $value: 'none' },
      },
      day: { $extensions: { kamui: { colorScheme: 'light', autoWhenDeviceIs: 'light' } }, bg: { $type: 'color', $value: '#ffffff' } },
      sepia: { bg: { $type: 'color', $value: '#f4ecd8' } },
    });
    expect(css).toContain("@font-face { font-family: 'Brand Sans'; font-style: normal; font-weight: 400 700; font-display: swap; src: url('/theme/fonts/brand-sans.woff2') format('woff2'); }");
    expect(css).toContain(':root {\n  color-scheme: dark;\n  --k-bg: #0000ff; /* Page */');
    expect(css).toContain('--k-gradient: linear-gradient(90deg, var(--k-accent) 0%, #00ff00 100%);');
    expect(css).toContain("--k-font: 'Brand Sans', sans-serif;");
    expect(css).toContain('--k-weight: 600;');
    expect(css).toContain('--k-radius: 12px;');
    expect(css).toContain('--k-dur: 0.2s;');
    expect(css).toContain('--k-shadow: 0px 2px 8px #0000ff;');
    expect(css).toContain('--k-ease: cubic-bezier(0, 0, 1, 1);');
    expect(css).toContain('--k-opacity: 0.5;');
    expect(css).toContain('--k-backdrop: none;');
    expect(css).toContain("[data-theme='night'] { color-scheme: dark; }");
    expect(css).toContain("[data-theme='day'] {\n  color-scheme: light;\n  --k-bg: #ffffff;\n}");
    expect(css).toContain("@media (prefers-color-scheme: light) {\n  [data-theme='auto'] {\n    color-scheme: light;\n    --k-bg: #ffffff;\n  }\n}");
    expect(css).toContain("[data-theme='sepia'] {\n  --k-bg: #f4ecd8;\n}");
    expect(css).not.toContain('--k-blue');
    expect(css).toContain('@media (prefers-reduced-motion: reduce) {\n  :root {\n    --k-dur: 0ms;\n  }\n}');
    expect(themeNames(css)).toEqual(['auto', 'night', 'day', 'sepia']);
  });
  test('refuses invalid measurements and theme names', () => {
    const base = { $extensions: { kamui: { base: true } } };
    expect(() => renderTokens({ dark: { ...base, gap: { $type: 'dimension', $value: { value: 8, unit: 's' } } } }))
      .toThrow('THEME_TOKEN_VALUE_INVALID: dimension');
    expect(() => renderTokens({ 'High Contrast': base })).toThrow('THEME_NAME_INVALID: High Contrast');
  });
  test('refuses a document without a base theme, an unknown alias and an unknown type', () => {
    expect(() => renderTokens({ a: { x: { $type: 'color', $value: '#000' } } })).toThrow('THEME_BASE_MISSING');
    expect(() => renderTokens({ a: { $extensions: { kamui: { base: true } }, x: { $type: 'color', $value: '{nowhere.y}' } } })).toThrow('THEME_ALIAS_UNKNOWN');
    expect(() => renderTokens({ a: { $extensions: { kamui: { base: true } }, x: { $type: 'strokeStyle', $value: 'solid' } } })).toThrow('THEME_TOKEN_TYPE_UNKNOWN');
  });
});
