const PREFIX = 'Guardians: ';
const hexOf = (text: string) => [...text].map((char) => char.charCodeAt(0).toString(16)).join('');
const textOf = (hex: string) => hex.replace(/../g, (byte) => String.fromCharCode(parseInt(byte, 16)));

/**
 * The guardian rule a call was refused by ("bad approval"), or null for any other failure. Some
 * nodes give the reason as text, others only as the felt. Read from the node's answer alone: the
 * error's message repeats what was sent, and a signature could spell a reason.
 */
export function guardianReason(error: unknown): string | null {
  const answered = JSON.stringify((error as { baseError?: { data?: unknown } } | null)?.baseError?.data ?? '');
  const text = answered.match(/Guardians: ([a-z0-9 ]+)/i)?.[1];
  if (text) return text;
  const felt = answered.match(new RegExp(`0x(${hexOf(PREFIX)}(?:[0-9a-f]{2})+)`, 'i'))?.[1];
  return felt ? textOf(felt).slice(PREFIX.length) : null;
}
