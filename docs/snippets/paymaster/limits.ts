// Who your paymaster pays for: a signed-in player, for their own account, a set number of times a
// minute (a day, for session approvals), and once per signed call. Kept in this process: with
// several servers, or if a restart must not forget, keep the maps in a shared store and make each check and write one atomic step.
import type { PaymasterInvoke } from '@starknetfoundation/kamui-sdk';
import type { PaymasterRouteOptions } from './handler';

/** `account` is null for a player your login has not linked to a Kamui account yet. */
export type Player = { id: string; account: string | null };

export type PlayerLimits = {
  /** The signed-in player behind a request, with the Kamui account your login linked to them. */
  playerOf(request: Request): Promise<Player | null>;
  callsPerMinute: number;
  /** Session approvals and renewals, which cost more than a call, per player and day. Default: 3. */
  approvalsPerDay?: number;
  /** Refuse a call that stays valid longer than this. The SDK signs for 600 seconds. */
  maxValidForSeconds?: number;
};

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

export function playerLimits(options: PlayerLimits): PaymasterRouteOptions['isAllowed'] {
  const { playerOf, callsPerMinute, approvalsPerDay = 3, maxValidForSeconds = 900 } = options;
  const paid = new Map<string, number>(); // account and nonce, until the signed call expires
  const calls = new Map<string, number[]>(); // player, and when each of the last minute's calls came
  const approvals = new Map<string, number[]>(); // the same, for the last day's session approvals

  const forget = (now: number) => {
    for (const [call, expires] of paid) if (expires <= now) paid.delete(call);
    for (const [id, times] of calls) if (times.every((time) => now - time >= MINUTE)) calls.delete(id);
    for (const [id, times] of approvals) if (times.every((time) => now - time >= DAY)) approvals.delete(id);
  };

  return async (
    request: Request,
    { account, nonce, executeBefore }: PaymasterInvoke,
    what: 'calls' | 'approval' = 'calls',
  ) => {
    const player = await playerOf(request);
    // Only their own account, or one player could put another's nonces on record.
    // A first approval comes before there is an account to link, so it passes without one.
    if (!player) return false;
    if (player.account === null ? what === 'calls' : BigInt(player.account) !== BigInt(account)) return false;

    // No `await` from here on: two requests at the same moment cannot both pass.
    const now = Date.now();
    forget(now);
    const expires = executeBefore * 1000;
    if (expires <= now || expires > now + maxValidForSeconds * 1000) return false;
    const call = `${BigInt(account)}:${BigInt(nonce)}`;
    if (paid.has(call)) return 'in-flight';
    const [recent, period, most] =
      what === 'approval' ? ([approvals, DAY, approvalsPerDay] as const) : ([calls, MINUTE, callsPerMinute] as const);
    const times = (recent.get(player.id) ?? []).filter((time) => now - time < period);
    if (times.length >= most) return 'rate-limited';
    recent.set(player.id, [...times, now]);
    paid.set(call, expires);
    return true;
  };
}
