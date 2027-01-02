import { log } from '../../log';
import { fetchWithTimeout } from '../../net';
import type { GovernanceAlert } from './governance';
import type { Alert, PassResult, WatcherDeps } from './types';
import { IncompletePassError } from './verification';

/** The log label of a failed pass: the class of what went wrong, never its message. */
export const failureName = (e: unknown): string => {
  const cause = e instanceof IncompletePassError ? e.reason : e;
  return cause instanceof Error ? cause.constructor.name : 'UNKNOWN';
};

/**
 * A code for a failed pass, safe to log: one of a fixed set, or a message the watcher wrote itself.
 * starknet.js rethrows transport failures (an HTTP error page, a refused or reset connection) as a
 * bare `Error` holding only the message, and that message can carry the RPC URL and its API key,
 * so it is matched against known shapes here and never logged as is.
 */
export const failureCode = (e: unknown): string => {
  const cause = e instanceof IncompletePassError ? e.reason : e;
  if (!(cause instanceof Error)) return 'UNKNOWN';
  const code = (cause as { code?: unknown }).code;
  if (cause.constructor.name === 'RpcError' && typeof code === 'number') return `RPC_ERROR_${code}`;
  const message = cause.message;
  // The watcher's own fixed codes ('WATCHER_HEAD_INVALID'), and the JWKS fetch's 'HTTP 503'.
  if (/^WATCHER_[A-Z_]+$/.test(message)) return message;
  if (/^HTTP [0-9]{3}$/.test(message)) return message.replace(' ', '_');
  if (cause.name === 'TimeoutError' || /timed? ?out/i.test(message)) return 'TIMEOUT';
  if (cause instanceof SyntaxError || /JSON|Unexpected token|Unrecognized token|Unexpected end/i.test(message)) return 'RPC_RESPONSE_NOT_JSON';
  if (/ECONNREFUSED|ECONNRESET|ConnectionRefused|ConnectionClosed|Unable to connect|fetch failed|socket|network/i.test(message)) return 'NETWORK';
  return 'UNCLASSIFIED';
};

/** Include source and comparison material so a changed issuer key is a new incident. */
export function alertIdentity(alert: Alert): string {
  return JSON.stringify([alert.source, alert.reason, alert.transactionHash ?? null, alert.iss, alert.kid, alert.onChainHash ?? null, alert.issuerHash ?? null]);
}

/** `2h 5m`, `45m`, `30s`. */
export function formatDuration(seconds: number): string {
  const h = Math.floor(seconds / 3600), m = Math.floor((seconds % 3600) / 60);
  return h ? `${h}h ${m}m` : m ? `${m}m` : `${seconds}s`;
}

/** Tells the outside world. The log line is the alert of record; the webhook is best effort and its failure is logged. */
export async function raise(alerts: Alert[], deps: Pick<WatcherDeps, 'webhookUrl' | 'send'>, governance: GovernanceAlert[] = []): Promise<void> {
  for (const alert of alerts) {
    log('error', 'registry_key_alert', { source: alert.source, reason: alert.reason, iss: alert.iss, kid: alert.kid, on_chain_hash: alert.onChainHash, issuer_hash: alert.issuerHash, block: alert.blockNumber, tx: alert.transactionHash, in_effect: alert.inEffect, missing_since: alert.missingSince, missing_for_seconds: alert.missingForSeconds });
  }
  for (const alert of governance) {
    log('error', 'registry_governance_alert', { ...alert.detail, source: alert.source, reason: alert.reason, block: alert.blockNumber, tx: alert.transactionHash, in_effect: alert.inEffect });
  }
  const count = alerts.length + governance.length;
  if (!count || !deps.webhookUrl) return;
  try {
    const lines = [
      ...alerts.map((a) => `${a.reason} ${a.source} ${a.iss} kid ${a.kid}${a.missingForSeconds !== undefined ? ` missing for ${formatDuration(a.missingForSeconds)} (since ${a.missingSince})` : ''}${a.transactionHash ? ` tx ${a.transactionHash}` : ''}`),
      ...governance.map((a) => `${a.reason} ${a.source} ${Object.entries(a.detail).map(([k, v]) => `${k} ${v}`).join(' ')}${a.transactionHash ? ` tx ${a.transactionHash}` : ''}`),
    ];
    const text = `Kamui key registry: ${count} alert(s). ${lines.join('; ')}`;
    const res = await fetchWithTimeout(deps.webhookUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text, alerts: [...alerts, ...governance] }) }, 10_000, deps.send);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
  } catch {
    log('error', 'watcher_webhook_failed', { alerts: count });
  }
}

export function report(result: PassResult, deps: Pick<WatcherDeps, 'missingKeyGraceSeconds'>): void {
  for (const key of result.pendingMissing ?? []) log('warn', 'registry_key_missing_within_grace', { iss: key.iss, kid: key.kid, missing_since: key.missingSince, missing_for_seconds: key.missingForSeconds, grace_seconds: deps.missingKeyGraceSeconds ?? 0 });
  for (const key of result.retired ?? []) {
    const line = { iss: key.iss, kid: key.kid, tx: key.transactionHash, retired_since: key.retiredSince, remove_by: key.removeBy };
    if (key.isNew) log('warn', 'registry_key_retired', line);
    if (key.due) log('error', 'registry_key_removal_due', { ...line, reason: key.due });
    else if (!key.isNew) log('info', 'registry_key_awaiting_removal', line);
  }
  for (const event of result.unverifiable) log('warn', 'registry_key_unverifiable', { iss: event.iss, kid: event.kid, block: event.blockNumber, tx: event.transactionHash });
  for (const event of result.governanceHistory) log('info', 'registry_governance_history', { ...event.detail, reason: event.reason, block: event.blockNumber, tx: event.transactionHash });
  for (const iss of result.issuersUnavailable) log('error', 'watcher_issuer_unavailable', { iss });
  log(result.alerts.length || result.governance.length || result.issuersUnavailable.length ? 'error' : 'info', 'registry_keys_checked', { verified: result.verified, alerts: result.alerts.length, governance_alerts: result.governance.length, unverifiable: result.unverifiable.length, retired: result.retired?.length ?? 0, issuers_unavailable: result.issuersUnavailable.length, class_hash: result.classHash });
}
