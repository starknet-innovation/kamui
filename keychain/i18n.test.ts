import { expect, test } from 'bun:test';
import { describeRequestProblem, type RequestProblem } from '../sdk/src';
import { explainRequestProblem } from './src/approval-controller';
import { ltr, plainText } from './src/bidi';
import { applyLocale, availableLocales, directionFor, pickLocale, setLocale, TABLES } from './src/i18n';
import { ar } from './src/i18n/ar';
import { en } from './src/i18n/en';
import { es } from './src/i18n/es';
import type { Strings } from './src/i18n/strings';

// Each value as a reader would see it: a function is called with a sample for every parameter.
const rendered = (table: Strings) =>
  Object.entries(table).map(([key, value]) => {
    if (typeof value === 'string') return [key, value] as const;
    const call = value as (...args: unknown[]) => unknown;
    return [key, call(...Array.from({ length: call.length }, () => 2))] as const;
  });

test('every English value is a non-empty string, or a function that makes one', () => {
  for (const [key, value] of Object.entries(en)) {
    expect(typeof value === 'string' || typeof value === 'function', key).toBe(true);
  }
  for (const [key, text] of rendered(en)) {
    expect(typeof text, key).toBe('string');
    expect((text as string).trim().length > 0, key).toBe(true);
  }
});

test('no sentence uses an em dash or an en dash, in any language', () => {
  for (const [locale, table] of Object.entries(TABLES))
    for (const [key, text] of rendered(table))
      expect(/[\u2013\u2014]/.test(text as string), `${locale}.${key}`).toBe(false);
});

test('the language is the app one when the browser lists it, then the browser ones, each by exact tag then base language, then English', () => {
  const available = ['en', 'es', 'pt-BR'];
  expect(pickLocale('es', ['en-US', 'es-AR'], available)).toBe('es');
  expect(pickLocale('es-MX', ['en', 'es'], available)).toBe('es');
  expect(pickLocale('pt-BR', ['pt'], available)).toBe('pt-BR');
  expect(pickLocale('PT-br', ['pt-PT', 'en'], available)).toBe('pt-BR');
  expect(pickLocale('pt', ['pt-PT', 'en'], available)).toBe('en');
  expect(pickLocale(undefined, ['fr-FR', 'es-AR', 'en'], available)).toBe('es');
  expect(pickLocale('xx', ['en-US'], available)).toBe('en');
  expect(pickLocale('xx', ['es-CO'], available)).toBe('es');
  expect(pickLocale(undefined, [], available)).toBe('en');
  expect(pickLocale('', ['th-TH', 'vi'], available)).toBe('en');
});

test('the app cannot pick a language the browser does not list', () => {
  const available = ['en', 'es', 'ar'];
  expect(pickLocale('es', ['en-US'], available)).toBe('en');
  expect(pickLocale('ar', ['en-US', 'fr'], available)).toBe('en');
  expect(pickLocale('es', [], available)).toBe('en');
  // The browser's second language is enough, and the app's choice then beats the browser's first.
  expect(pickLocale('ar', ['en-US', 'ar-EG'], available)).toBe('ar');
  expect(pickLocale('es', ['en-US', 'es'], available)).toBe('es');
});

test('Arabic, Hebrew, Persian and Urdu are written right to left, in any region', () => {
  for (const tag of ['ar', 'ar-EG', 'he', 'he-IL', 'fa', 'fa-IR', 'ur', 'ur-PK', 'AR'])
    expect(directionFor(tag)).toBe('rtl');
  for (const tag of ['en', 'es-MX', 'th', 'vi', 'xx', '', 'arn', 'heb']) expect(directionFor(tag)).toBe('ltr');
});

test('every table is complete: a non-empty string or a function for every key of en', () => {
  for (const [locale, table] of Object.entries(TABLES)) {
    expect(Object.keys(table).sort(), locale).toEqual(Object.keys(en).sort());
    for (const [key, text] of rendered(table)) {
      expect(typeof text, `${locale}.${key}`).toBe('string');
      expect((text as string).trim().length > 0, `${locale}.${key}`).toBe(true);
    }
  }
});

// The parameters a function declares, from its source: `count` takes a number, `unidentified` and
// `notFungible` a flag, and every other one a marker that must come out in the sentence.
const parameters = (value: (...args: unknown[]) => unknown) =>
  (/^\(([^)]*)\)/.exec(value.toString())?.[1] ?? '')
    .split(',')
    .map((part) => part.split(':')[0]!.trim())
    .filter(Boolean);

test('every translation keeps every value it is given', () => {
  for (const [locale, table] of Object.entries(TABLES)) {
    for (const [key, value] of Object.entries(table)) {
      if (typeof value !== 'function') continue;
      const names = parameters(value);
      // A parameter the translation leaves out would pass the type check and never be looked for.
      expect(names.length, `${locale}.${key} parameters`).toBe(parameters(en[key as keyof Strings] as never).length);
      const flags = new Set(['unidentified', 'notFungible']);
      const args = names.map((name, index) => (name === 'count' ? 2 : flags.has(name) ? false : `<${index}>`));
      const text = (value as (...args: unknown[]) => string)(...args);
      names.forEach((name, index) => {
        if (name !== 'count' && !flags.has(name))
          expect(text.includes(`<${index}>`), `${locale}.${key} ${name}`).toBe(true);
      });
    }
  }
});

test('Spanish follows the house rules: no dashes, no exclamation marks, tú and never usted', () => {
  for (const [key, text] of rendered(es)) {
    expect(/[\u2013\u2014!\u00a1]/.test(text as string), key).toBe(false);
    expect(/\busted(es)?\b/i.test(text as string), key).toBe(false);
  }
  // A question opens with its mark, as Spanish writes it.
  for (const [key, text] of rendered(es))
    if ((text as string).endsWith('?')) expect((text as string).includes('¿'), key).toBe(true);
});

// One sample per code: the type makes a new code in the SDK fail to compile here until it has one.
const REQUEST_PROBLEMS: { [C in RequestProblem['code']]: Extract<RequestProblem, { code: C }> } = {
  TARGETS_ACCOUNT: { code: 'TARGETS_ACCOUNT', entrypoint: 'add_owner' },
  OUTSIDE_EXECUTION_AS_MESSAGE: { code: 'OUTSIDE_EXECUTION_AS_MESSAGE' },
  NO_NETWORK: { code: 'NO_NETWORK' },
  OTHER_NETWORK: { code: 'OTHER_NETWORK' },
};

test("a refused request's problems read in English exactly as the SDK describes them, and are translated", () => {
  try {
    for (const problem of Object.values(REQUEST_PROBLEMS)) {
      setLocale('en');
      const english = explainRequestProblem(problem);
      expect(plainText(english), problem.code).toBe(describeRequestProblem(problem));
      for (const locale of Object.keys(TABLES).filter((tag) => tag !== 'en')) {
        setLocale(locale);
        expect(explainRequestProblem(problem), `${locale} ${problem.code}`).not.toBe(english);
      }
    }
    // The entrypoint is a machine value: marked left to right inside the sentence.
    setLocale('en');
    expect(explainRequestProblem(REQUEST_PROBLEMS.TARGETS_ACCOUNT)).toBe(
      `'${ltr('add_owner')}' targets your account itself`,
    );
  } finally {
    setLocale('en');
  }
});

test('Arabic follows the house rules: no dashes, no exclamation marks, Arabic question marks', () => {
  for (const [key, text] of rendered(ar)) {
    expect(/[\u2013\u2014!]/.test(text as string), key).toBe(false);
    // A question ends with the Arabic question mark, not the Latin one.
    expect((text as string).includes('?'), key).toBe(false);
  }
  // Every value has Arabic in it, except the ones that are only names, values or units.
  const latinOnly = rendered(ar).filter(([, text]) => !/[\u0600-\u06ff]/.test(text as string));
  expect(latinOnly.map(([key]) => key).sort()).toEqual(
    ['evictedOwner', 'momentWithTime', 'limitUntilIn', 'networkMainnet', 'networkOther'].sort(),
  );
});

test('Arabic counts take the plural form of their number', () => {
  expect(ar.minutes(1, '1')).toBe('1 دقيقة');
  expect(ar.minutes(2, '2')).toBe('2 دقيقتان');
  expect(ar.minutes(3, '3')).toBe('3 دقائق');
  expect(ar.minutes(11, '11')).toBe('11 دقيقة');
  expect(ar.minutes(0, '0')).toBe('0 دقيقة');
  expect(ar.guardianCount(5, '5')).toBe('5 أوصياء');
});

test('an Arabic browser with no language from the app gets the Arabic table, right to left', () => {
  expect(pickLocale(undefined, ['ar-EG', 'en'], ['en', 'es', 'ar'])).toBe('ar');
  expect(pickLocale('ar', ['en-US', 'ar'], ['en', 'es', 'ar'])).toBe('ar');
  expect(directionFor('ar')).toBe('rtl');
});

test('the page uses only the tables the server serves, and never a tag it has no table for', () => {
  const html = { lang: '', dir: '' };
  const saved = (globalThis as { document?: unknown }).document;
  (globalThis as { document?: unknown }).document = { documentElement: html };
  try {
    expect(availableLocales()).toEqual(['en', 'es']);
    expect(availableLocales(['ar'])).toEqual(['en', 'es', 'ar']);
    expect(availableLocales(['he'])).toEqual(['en', 'es']);
    applyLocale(undefined, ['ar-EG', 'es'], availableLocales());
    expect(html).toEqual({ lang: 'es', dir: 'ltr' });
    applyLocale(undefined, ['ar-EG', 'es'], availableLocales(['ar']));
    expect(html).toEqual({ lang: 'ar', dir: 'rtl' });
    applyLocale(undefined, ['xx', 'en'], ['en', 'xx']);
    expect(html).toEqual({ lang: 'en', dir: 'ltr' });
  } finally {
    setLocale('en');
    (globalThis as { document?: unknown }).document = saved;
  }
});
