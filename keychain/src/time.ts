// Times and counts as the pages say them: a moment is relative and absolute at once ("in 48 hours
// (Sat 13 Dec, 14:05)"), a period is in the largest unit that divides it, and a count agrees
// with its noun.

/** "1 permission", "2 permissions". */
export const plural = (count: number, noun: string, plural = `${noun}s`) => `${count} ${count === 1 ? noun : plural}`;

const absoluteFormat = (seconds: number): Intl.DateTimeFormatOptions => ({
  weekday: 'short',
  day: 'numeric',
  month: 'short',
  ...(new Date(seconds * 1000).getFullYear() === new Date().getFullYear() ? {} : { year: 'numeric' }),
  hour: '2-digit',
  minute: '2-digit',
});

/** A moment in the user's local time: "Sat 13 Dec, 14:05" (with the year when it is not this one). */
export const localTime = (seconds: number) => new Date(seconds * 1000).toLocaleString(undefined, absoluteFormat(seconds));

/** A moment with its time zone, for an expiry: "Sat 13 Dec, 14:05 CST". */
export const localTimeWithZone = (seconds: number) => new Date(seconds * 1000).toLocaleString(undefined, { ...absoluteFormat(seconds), timeZoneName: 'short' });

/** A day in the user's local time: "22 Dec" (with the year when it is not this one). */
export function localDay(seconds: number): string {
  const { day, month, year } = absoluteFormat(seconds);
  return new Date(seconds * 1000).toLocaleDateString(undefined, { day, month, year });
}

/** A past moment inside a sentence: "22 Dec at 20:24". */
export const localDayAndTime = (seconds: number) =>
  `${localDay(seconds)} at ${new Date(seconds * 1000).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })}`;

/**
 * The time left until a deadline, rounded down so it never says more than there is: "6 days",
 * "71 hours", "5 minutes". `now` is the chain's clock, not this computer's.
 */
export function timeLeft(seconds: number, now: number): string {
  const left = Math.max(0, seconds - now);
  if (left >= 72 * 3600) return plural(Math.floor(left / 86_400), 'day');
  if (left >= 3600) return plural(Math.floor(left / 3600), 'hour');
  return plural(Math.max(1, Math.floor(left / 60)), 'minute');
}

/** How far off a moment is: "in 3 minutes", "in 48 hours", "in 7 days", or "now" once reached. */
export function relative(seconds: number): string {
  const left = seconds - Math.floor(Date.now() / 1000);
  if (left <= 0) return 'now';
  if (left < 3600) return `in ${plural(Math.max(1, Math.ceil(left / 60)), 'minute')}`;
  if (left < 72 * 3600) return `in ${plural(Math.ceil(left / 3600), 'hour')}`;
  return `in ${plural(Math.round(left / 86_400), 'day')}`;
}

/** "in 48 hours (Sat 13 Dec, 14:05)", or "now" once the moment has passed. */
export function inWords(seconds: number): string {
  const words = relative(seconds);
  return words === 'now' ? words : `${words} (${localTime(seconds)})`;
}

/** A period in words: "hour", "2 hours", "24 hours", "7 days", "90 seconds". Said after "every". */
export function durationWords(seconds: number): string {
  if (seconds >= 2 * 86_400 && seconds % 86_400 === 0) return plural(seconds / 86_400, 'day');
  if (seconds % 3600 === 0) return seconds === 3600 ? 'hour' : plural(seconds / 3600, 'hour');
  if (seconds % 60 === 0) return seconds === 60 ? 'minute' : plural(seconds / 60, 'minute');
  return plural(seconds, 'second');
}

/** A span so far, in its two largest units: "5 s", "1 min 20 s", "12 min", "1 h 5 min". */
export function elapsedWords(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return seconds % 60 ? `${minutes} min ${seconds % 60} s` : `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  return minutes % 60 ? `${hours} h ${minutes % 60} min` : `${hours} h`;
}
