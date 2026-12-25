// The app credentials /sponsor accepted lately, so that a request that carries one is limited by
// app and not by client address. It decides which limit applies and nothing else: the credential
// is checked again for every request. Only an accepted credential of an app that has a budget is
// remembered, so made-up ones and new sign-ups stay under the limit of their address. Only its
// digest is kept.
import { digest } from '../sponsor/accounting';

const REMEMBER_MS = 10 * 60_000;

export class KnownCredentials {
  private readonly seen = new Map<string, number>();
  constructor(private readonly now: () => number = Date.now) {}

  private static id = (appKey: string, token: string) => digest(JSON.stringify([appKey, token]));

  add(appKey: string | null, token: string | null): void {
    if (!appKey || !token) return;
    const now = this.now();
    for (const [id, at] of this.seen) if (now - at >= REMEMBER_MS) this.seen.delete(id);
    this.seen.set(KnownCredentials.id(appKey, token), now);
  }

  /** What to count the request under, or null when the credential was not accepted lately. */
  find(appKey: string | null, token: string | null): string | null {
    if (!appKey || !token) return null;
    const at = this.seen.get(KnownCredentials.id(appKey, token));
    return at !== undefined && this.now() - at < REMEMBER_MS ? digest(appKey) : null;
  }
}
