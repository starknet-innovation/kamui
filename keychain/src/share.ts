// Sending a link to somebody: the device's share menu where the browser has one, or the clipboard.
import { plainText } from './bidi';

export const hasShareMenu = () => typeof navigator.share === 'function';

export async function copyText(text: string): Promise<void> {
  await navigator.clipboard.writeText(plainText(text));
}

/** What happened: `closed` is a share menu left without choosing anybody, which is not a failure. */
export async function shareText(text: string): Promise<'shared' | 'copied' | 'closed'> {
  if (hasShareMenu()) {
    try {
      await navigator.share({ text: plainText(text) });
      return 'shared';
    } catch (error) {
      if ((error as Error).name === 'AbortError') return 'closed';
    }
  }
  await copyText(text);
  return 'copied';
}
