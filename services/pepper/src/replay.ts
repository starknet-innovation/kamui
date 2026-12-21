/**
 * Nonce memory against replay of a captured request (audit finding M2 / M9).
 *
 * The token's nonce is `poseidon(device_public_key, blinding)`, chosen fresh by the keychain
 * for every sign-in attempt (sdk/src/login.ts, `beginLogin`), so one (iss, nonce) pair names
 * one attempt. The service remembers each pair it has answered until the token would be
 * refused anyway (`min(exp, iat + maxAgeSeconds)`), and refuses further requests for it once
 * `maxUses` is reached.
 *
 * Why `maxUses` is not simply 1: on a first sign-in the same request body is sent twice on
 * purpose. The keychain asks for the pepper (keychain/src/login.ts, `fetchPepper`), and the
 * backend then confirms that pepper with the same token and key proof before it pays for the
 * deployment (services/backend/src/services/recovery/pepper.ts, `confirmPepper`, called from
 * `/deploy/authenticated`). Retried submissions of that job are deduplicated by the backend
 * (`jobs.ts`, `hasSubmission`), so two is exactly what the normal flow needs.
 *
 * The memory is per process. It closes the replay window within one instance; several
 * instances need sticky routing or a shared store (DESIGN.md, section 4). It holds nonces
 * only, which are public values from the token, never a `sub` or a pepper.
 */
export class ReplayMemory {
  private seen = new Map<string, { uses: number; expiresAt: number }>();
  private nextSweepAt = 0;

  constructor(
    private now: () => number,
    /** Requests answered for one (iss, nonce) before the next is refused. */
    private maxUses: number,
    /** Entries kept at most. Past it, new nonces are refused rather than remembered. */
    private maxEntries: number,
    private sweepEveryMs = 60_000,
  ) {
    if (!Number.isInteger(maxUses) || maxUses < 1) throw new Error('maxUses must be a positive integer');
    if (!Number.isInteger(maxEntries) || maxEntries < 1) throw new Error('maxEntries must be a positive integer');
  }

  /**
   * Records one use of `(iss, nonce)`, forgotten at `expiresAt` (milliseconds since the epoch).
   * `replayed`: the pair has been answered `maxUses` times already. `full`: the pair is new and
   * the memory is at its cap even after dropping expired entries; the caller must refuse rather
   * than answer unremembered.
   */
  use(iss: string, nonce: string, expiresAt: number): 'ok' | 'replayed' | 'full' {
    const t = this.now();
    if (t >= this.nextSweepAt) this.sweep(t);
    const key = `${iss}\n${nonce}`;
    const entry = this.seen.get(key);
    if (entry && entry.expiresAt > t) {
      if (entry.uses >= this.maxUses) return 'replayed';
      entry.uses += 1;
      return 'ok';
    }
    if (entry) this.seen.delete(key);
    if (expiresAt <= t) return 'ok'; // nothing to remember: the token is refused from now on anyway
    if (this.seen.size >= this.maxEntries) {
      this.sweep(t);
      if (this.seen.size >= this.maxEntries) return 'full';
    }
    this.seen.set(key, { uses: 1, expiresAt });
    return 'ok';
  }

  /** Entries currently held (for tests and diagnostics). */
  get size(): number {
    return this.seen.size;
  }

  private sweep(t: number): void {
    for (const [k, e] of this.seen) if (e.expiresAt <= t) this.seen.delete(k);
    this.nextSweepAt = t + this.sweepEveryMs;
  }
}
