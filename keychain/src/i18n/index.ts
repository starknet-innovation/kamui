// The keychain's words, in the language the player reads. Every sentence a page shows comes from
// `t`, the active table; the code never writes one inline. A table is one file in this folder,
// registered in TABLES below. See keychain/README.md, "Languages".
//
// `t` is one object whose values are replaced when the language is chosen, so a module that
// imported it reads the chosen language. Read it when drawing, never at module load: a module
// evaluated before `setLocale` would keep English.
import { ar } from './ar';
import { en } from './en';
import { es } from './es';
import type { Strings } from './strings';

export type { Strings };

/** The tables a native speaker has reviewed, by BCP 47 tag. Adding a language is one file and one line here, once it is reviewed. */
const REVIEWED: Record<string, Strings> = { en, es };

/**
 * Tables written but not yet reviewed by a native speaker. The page uses one only where the
 * operator turned it on (`KAMUI_UNREVIEWED_LOCALES`, see keychain/README.md, "Languages"): a
 * review deployment, or the tests, which exercise Arabic as the right-to-left case.
 */
const UNREVIEWED: Record<string, Strings> = { ar };

const TABLES: Record<string, Strings> = { ...REVIEWED, ...UNREVIEWED };

export const REVIEWED_LOCALES: readonly string[] = Object.keys(REVIEWED);
export const UNREVIEWED_LOCALES: readonly string[] = Object.keys(UNREVIEWED);

/** The languages the page speaks: the reviewed ones, and the unreviewed ones named in `enabled`. */
export function availableLocales(enabled: readonly string[] = []): string[] {
  return [...REVIEWED_LOCALES, ...UNREVIEWED_LOCALES.filter((tag) => enabled.includes(tag))];
}

/** The active table. */
export const t: Strings = { ...en };

let active = 'en';

/** Loads the table for `locale` (a key of TABLES); anything else loads English. */
export function setLocale(locale: string) {
  const table = Object.hasOwn(TABLES, locale) ? TABLES[locale]! : en;
  Object.assign(t, table);
  active = table === en ? 'en' : locale;
}

/** The language of the active table. */
export const currentLocale = () => active;

/** Names as a choice: "Google, Apple or Discord". British English, as the tables write it: no comma before "or". */
export const anyOf = (names: readonly string[]) =>
  new Intl.ListFormat(active === 'en' ? 'en-GB' : active, { type: 'disjunction' }).format(names);

const RIGHT_TO_LEFT = new Set(['ar', 'he', 'fa', 'ur']);

/** The direction a language is written in: right to left for Arabic, Hebrew, Persian and Urdu, in any region. */
export function directionFor(locale: string): 'rtl' | 'ltr' {
  return RIGHT_TO_LEFT.has((locale.split('-')[0] ?? '').toLowerCase()) ? 'rtl' : 'ltr';
}

const baseOf = (tag: string) => tag.toLowerCase().split('-')[0] ?? '';

/**
 * The table to use: the language the app asked for, when the browser lists that language too,
 * then the browser's languages in order, each by its exact tag and then by its base language
 * ("es-MX" finds "es"), and English when none is available. Tags are compared without regard to
 * case. The app's choice counts only among the languages the player reads: otherwise a site could
 * put the approval screen, and its warnings, in a language the player does not understand.
 */
export function pickLocale(
  requested: string | undefined,
  navigatorLanguages: readonly string[],
  available: readonly string[],
): string {
  const byLower = new Map(available.map((tag) => [tag.toLowerCase(), tag]));
  const reads = requested && navigatorLanguages.some((tag) => baseOf(tag) === baseOf(requested));
  for (const wanted of [reads ? requested : undefined, ...navigatorLanguages]) {
    if (!wanted) continue;
    const lower = wanted.toLowerCase();
    const found = byLower.get(lower) ?? byLower.get(baseOf(wanted));
    if (found) return found;
  }
  return 'en';
}

/**
 * Chooses the language before the first page is drawn, and says it on the page: `lang` is the
 * table's, so a screen reader pronounces what is written, and `dir` is the table's too, so the
 * direction always agrees with the words (an app in Hebrew gets English, left to right, until
 * there is a Hebrew table; an Arabic browser gets the Arabic table, right to left). `available`
 * is what the server serves (`<html data-locales>`); a tag the page has no table for is ignored.
 */
export function applyLocale(
  requested: string | undefined,
  navigatorLanguages: readonly string[],
  available: readonly string[],
) {
  const locale = pickLocale(
    requested,
    navigatorLanguages,
    available.filter((tag) => Object.hasOwn(TABLES, tag)),
  );
  setLocale(locale);
  document.documentElement.lang = locale;
  document.documentElement.dir = directionFor(locale);
}
