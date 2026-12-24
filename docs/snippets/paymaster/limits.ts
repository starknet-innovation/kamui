// Who your paymaster pays for: a signed-in player, for their own account, a set number of times a
// minute, and once per signed call. Kept in this process: with several servers, or if a restart must
// not forget, keep both maps in a shared store and make each check and write one atomic step.
import type { PaymasterInvoke } from '@starknetfoundation/kamui-sdk';
import type { PaymasterRouteOptions } from './handler';

export type Player = { id: string; account: string };

export type PlayerLimits = {
  /** The signed-in player behind a request, with the Kamui account your login linked to them. */
  playerOf(request: Request): Promise<Player | null>;
  callsPerMinute: number;
  /** Refuse a call that stays valid longer than this. The SDK signs for 600 seconds. */
  maxValidForSeconds?: number;
};

const MINUTE = 60_000;

export function playerLimits(options: PlayerLimits): PaymasterRouteOptions['isAllowed'] {
  const { playerOf, callsPerMinute, maxValidForSeconds = 900 } = options;
  const paid = new Map<string, number>(); // account and nonce, until the signed call expires
  const recent = new Map<string, number[]>(); // player, and when each of the last minute's calls came

  const forget = (now: number) => {
    for (const [call, expires] of paid) if (expires <= now) paid.delete(call);
    for (const [id, times] of recent) if (times.every((time) => now - time >= MINUTE)) recent.delete(id);
  };

  return async (request: Request, { account, nonce, executeBefore }: PaymasterInvoke) => {
    const player = await playerOf(request);
    // Only their own account, or one player could put another's nonces on record.
    if (!player || BigInt(player.account) !== BigInt(account)) return false;

    // No `await` from here on: two requests at the same moment cannot both pass.
    const now = Date.now();
    forget(now);
    const expires = executeBefore * 1000;
    if (expires <= now || expires > now + maxValidForSeconds * 1000) return false;
    const call = `${BigInt(account)}:${BigInt(nonce)}`;
    if (paid.has(call)) return 'in-flight';
    const times = (recent.get(player.id) ?? []).filter((time) => now - time < MINUTE);
    if (times.length >= callsPerMinute) return 'rate-limited';
    recent.set(player.id, [...times, now]);
    paid.set(call, expires);
    return true;
  };
}
