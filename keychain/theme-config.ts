// The theme: where it is read from, which theme names it offers, and how tokens.css is written
// from tokens.json. Pure functions here, so they are unit tested (theme-config.test.ts); the
// server and scripts/theme-build.ts call them.
import { constants } from 'node:fs';
import { open, readdir, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';

export const THEME_PATH = '/theme/';
export const TOKENS_PATH = '/theme/tokens.css';
export const FONTS_PATH = '/theme/fonts/';

/** A font file name the server will serve: lower-case letters, digits and hyphens, .woff2 only. */
const FONT_FILE = /^[a-z0-9][a-z0-9-]*\.woff2$/;

// Theme names use lowercase ASCII identifiers. Skip comments and strings before scanning
// selectors so examples in comments or generated content cannot advertise a theme.
export function themeNames(tokensCss: string): string[] {
  const names = new Set<string>(['auto']);
  const commentsOrStrings = /\/\*[\s\S]*?\*\/|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'/g;
  const withoutComments = tokensCss.replace(commentsOrStrings, (part) => part.startsWith('/*') ? ' ' : part);
  const selectorOrString = /\[\s*data-theme\s*=\s*(["']?)([a-z][a-z0-9-]*)\1\s*\]|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'/g;
  for (const [, , name] of withoutComments.matchAll(selectorOrString)) {
    if (name) names.add(name);
  }
  return [...names];
}

/** KAMUI_THEME: one of the names the tokens offer, else 'auto'. */
export function pickTheme(requested: string | undefined, names: readonly string[]): string {
  return requested !== undefined && requested !== 'auto' && names.includes(requested) ? requested : 'auto';
}

export type Theme = { dir: string; tokens: string; themes: string[]; fonts: Map<string, Uint8Array> };

async function resolveThemePath(root: string, path: string): Promise<string | undefined> {
  const resolved = await realpath(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  });
  if (resolved === undefined) return undefined;
  const fromRoot = relative(root, resolved);
  if (!fromRoot || fromRoot === '..' || fromRoot.startsWith(`..${sep}`) || isAbsolute(fromRoot)) {
    throw new Error(`THEME_PATH_OUTSIDE_FOLDER: ${path}`);
  }
  return resolved;
}

async function readThemeFile(path: string): Promise<Buffer> {
  // Reject a leaf replaced by a symlink after resolution. Nonblocking open lets us check the
  // descriptor type before reading, even if a named pipe has been placed at the path.
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!(await file.stat()).isFile()) throw new Error(`THEME_NOT_REGULAR_FILE: ${path}`);
    return await file.readFile();
  } finally {
    await file.close();
  }
}

/** Load public theme assets at startup, following only links that resolve within the theme folder. */
export async function loadTheme(dir: string): Promise<Theme> {
  const root = await realpath(dir);
  const tokensPath = await resolveThemePath(root, join(root, 'tokens.css'));
  if (!tokensPath) throw new Error(`THEME_TOKENS_MISSING: ${dir}/tokens.css`);
  const tokens = (await readThemeFile(tokensPath)).toString('utf8');
  const fonts = new Map<string, Uint8Array>();
  const fontsDir = await resolveThemePath(root, join(root, 'fonts'));
  if (fontsDir) {
    for (const name of (await readdir(fontsDir)).sort()) {
      if (!FONT_FILE.test(name)) continue;
      const path = await resolveThemePath(root, join(fontsDir, name));
      if (path) fonts.set(`${FONTS_PATH}${name}`, await readThemeFile(path));
    }
  }
  return { dir, tokens, themes: themeNames(tokens), fonts };
}

// Kamui tokens.json to tokens.css.
//
// The document is a group of groups. A group with "$extensions": { "kamui": { "css": false } }
// is a palette for aliasing only (the Starknet brand colours) and is not written. Every other
// group is a theme: its keys are the custom property names without the prefix, each token a
// { "$type", "$value" } object. The theme marked "base": true is written to :root (and to an
// empty [data-theme='name'] block so the name is offered); the others are written as
// [data-theme='name'] blocks holding only what differs. A theme marked
// "autoWhenDeviceIs": "light" | "dark" is also what 'auto' resolves to on such a device.
// Aliases "{group.token}" become var(--k-token) inside a theme and the literal value for a palette.

type Token = { $type?: string; $value: unknown; $description?: string };
type Group = Record<string, unknown> & { $description?: string; $extensions?: { kamui?: Record<string, unknown> } };
type Font = { family: string; file: string; weights: string };

const isToken = (value: unknown): value is Token => typeof value === 'object' && value !== null && '$value' in value;

function cssFontFamily(families: string[]): string {
  return families.map((family) => (/[\s]/.test(family) ? `'${family}'` : family)).join(', ');
}

function cssMeasurement(value: unknown, type: 'dimension' | 'duration'): string {
  if (typeof value === 'string') return value;
  const units = type === 'dimension' ? ['px', 'rem'] : ['ms', 's'];
  const measurement = value as { value?: unknown; unit?: unknown } | null | undefined;
  if (typeof measurement?.value === 'number' && Number.isFinite(measurement.value) &&
      typeof measurement.unit === 'string' && units.includes(measurement.unit)) {
    return `${measurement.value}${measurement.unit}`;
  }
  throw new Error(`THEME_TOKEN_VALUE_INVALID: ${type}`);
}

function cssValue(token: Token, resolve: (alias: string) => string): string {
  const value = token.$value;
  if (typeof value === 'string' && /^\{[^}]+\}$/.test(value)) return resolve(value.slice(1, -1));
  switch (token.$type) {
    case 'dimension': case 'duration':
      return cssMeasurement(value, token.$type);
    case 'color': case 'css':
      if (typeof value === 'string') return value;
      throw new Error(`THEME_TOKEN_VALUE_INVALID: ${token.$type}`);
    case 'number': case 'fontWeight':
      return String(value);
    case 'fontFamily':
      return cssFontFamily(Array.isArray(value) ? (value as string[]) : [String(value)]);
    case 'cubicBezier':
      return `cubic-bezier(${(value as number[]).join(', ')})`;
    case 'shadow': {
      const s = value as { offsetX: string; offsetY: string; blur: string; spread?: string; color: string };
      const colour = /^\{[^}]+\}$/.test(s.color) ? resolve(s.color.slice(1, -1)) : s.color;
      return [s.offsetX, s.offsetY, s.blur, s.spread && s.spread !== '0px' ? s.spread : null, colour].filter(Boolean).join(' ');
    }
    case 'gradient': {
      const stops = value as { color: string; position: number }[];
      const text = stops.map((stop) => `${/^\{[^}]+\}$/.test(stop.color) ? resolve(stop.color.slice(1, -1)) : stop.color} ${Math.round(stop.position * 100)}%`).join(', ');
      return `linear-gradient(90deg, ${text})`;
    }
    default:
      throw new Error(`THEME_TOKEN_TYPE_UNKNOWN: ${token.$type}`);
  }
}

export function renderTokens(document: Group, prefix = '--k-'): string {
  const kamui = (group: Group) => (group.$extensions?.kamui ?? {}) as Record<string, unknown>;
  const groups = Object.entries(document).filter(([key, value]) => !key.startsWith('$') && typeof value === 'object' && value !== null) as [string, Group][];
  const palettes = new Map(groups.filter(([, group]) => kamui(group).css === false));
  const themes = groups.filter(([, group]) => kamui(group).css !== false);
  for (const [name] of themes) {
    if (!/^[a-z][a-z0-9-]*$/.test(name) || name === 'auto') throw new Error(`THEME_NAME_INVALID: ${name}`);
  }
  const base = themes.find(([, group]) => kamui(group).base === true);
  if (!base) throw new Error('THEME_BASE_MISSING: one theme group needs "$extensions": { "kamui": { "base": true } }');
  const tokensOf = (group: Group) => Object.entries(group).filter(([key, value]) => !key.startsWith('$') && isToken(value)) as [string, Token][];
  const resolve = (theme: Group) => (alias: string): string => {
    const [groupName, tokenName] = alias.split('.');
    if (!groupName || !tokenName) throw new Error(`THEME_ALIAS_INVALID: {${alias}}`);
    const palette = palettes.get(groupName);
    if (palette) {
      const token = palette[tokenName];
      if (!isToken(token)) throw new Error(`THEME_ALIAS_UNKNOWN: {${alias}}`);
      return cssValue(token, resolve(theme));
    }
    if (!themes.some(([name]) => name === groupName)) throw new Error(`THEME_ALIAS_UNKNOWN: {${alias}}`);
    return `var(${prefix}${tokenName})`;
  };
  const lines = (theme: Group, indent: string) => tokensOf(theme).map(([name, token]) => {
    const note = token.$description ? ` /* ${token.$description} */` : '';
    return `${indent}${prefix}${name}: ${cssValue(token, resolve(theme))};${note}`;
  });
  const fonts = (kamui(document).fonts ?? []) as Font[];
  const out: string[] = [];
  out.push('/*');
  out.push(' * Kamui design tokens. Written by scripts/theme-build.ts from tokens.json: edit that file and run');
  out.push(' * the script, or edit this one directly if you do not use the JSON.');
  if (document.$description) out.push(` * ${document.$description}`);
  out.push(' */');
  out.push('');
  for (const font of fonts) {
    out.push(`@font-face { font-family: '${font.family}'; font-style: normal; font-weight: ${font.weights}; font-display: swap; src: url('${FONTS_PATH}${font.file}') format('woff2'); }`);
  }
  if (fonts.length) out.push('');
  out.push('/* Animatable custom property (Chrome, Safari 16.4+, Firefox 128+). Elsewhere the border light is static. */');
  out.push(`@property ${prefix}angle { syntax: '<angle>'; inherits: false; initial-value: 0deg; }`);
  out.push('');
  const [baseName, baseGroup] = base;
  if (baseGroup.$description) out.push(`/* ${baseGroup.$description} */`);
  out.push(':root {');
  if (kamui(baseGroup).colorScheme) out.push(`  color-scheme: ${kamui(baseGroup).colorScheme};`);
  out.push(...lines(baseGroup, '  '));
  out.push('}');
  out.push(`[data-theme='${baseName}'] {${kamui(baseGroup).colorScheme ? ` color-scheme: ${kamui(baseGroup).colorScheme};` : ''} }`);
  for (const [name, group] of themes) {
    if (name === baseName) continue;
    out.push('');
    if (group.$description) out.push(`/* ${group.$description} */`);
    const body = [...(kamui(group).colorScheme ? [`  color-scheme: ${kamui(group).colorScheme};`] : []), ...lines(group, '  ')];
    out.push(`[data-theme='${name}'] {`, ...body, '}');
    const device = kamui(group).autoWhenDeviceIs;
    if (device === 'light' || device === 'dark') {
      out.push(`@media (prefers-color-scheme: ${device}) {`, `  [data-theme='auto'] {`, ...body.map((line) => `  ${line}`), '  }', '}');
    }
  }
  const durations = tokensOf(baseGroup).filter(([, token]) => token.$type === 'duration');
  if (durations.length) {
    out.push('', '@media (prefers-reduced-motion: reduce) {', '  :root {');
    out.push(...durations.map(([name]) => `    ${prefix}${name}: 0ms;`));
    out.push('  }', '}');
  }
  return out.join('\n') + '\n';
}
