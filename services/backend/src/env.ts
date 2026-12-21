import { existsSync, readFileSync } from 'node:fs';
import { RpcProvider } from 'starknet';
import { shortStringFelt } from './short-string';
import { accountClasses, type AccountClasses } from '@kamui/shared/account-classes';

// Kamui: public deployment addresses live in deployments.env, loaded here. Upstream keeps them
// in a committed .env, which this repository's rules do not allow. Values already in the
// environment win. Secrets stay in .env.local, which Bun loads by itself.
const DEPLOYMENTS = `${import.meta.dir}/../deployments.env`;
if (existsSync(DEPLOYMENTS)) {
  for (const line of readFileSync(DEPLOYMENTS, 'utf8').split('\n')) {
    const match = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
    if (match && process.env[match[1]!] === undefined) process.env[match[1]!] = match[2]!;
  }
}

/**
 * The KamuiAccount class hash for `chain`. The class differs per network (each build pins that
 * network's JwkRegistry), so deployments.env keeps one per chain, `<CHAIN>_KAMUI_ACCOUNT_CLASS_HASH`,
 * written by scripts/declare-account.ts. An explicit KAMUI_ACCOUNT_CLASS_HASH in the environment
 * (how deployed services are configured) wins.
 */
export function accountClassHash(chain: string, vars: Record<string, string | undefined> = process.env): string {
  return accountClasses(chain, vars).current;
}

/**
 * The classes this deployment serves for `chain`: the current one and the legacy ones from
 * `KAMUI_LEGACY_ACCOUNT_CLASS_HASHES` or `<CHAIN>_KAMUI_LEGACY_ACCOUNT_CLASS_HASHES` (comma
 * separated; scripts/declare-account.ts moves the previous current class there). Accounts of a
 * legacy class are served but never deployed (packages/shared/src/account-classes.ts).
 */
export function servedAccountClasses(chain: string, vars: Record<string, string | undefined> = process.env): AccountClasses {
  return accountClasses(chain, vars);
}

export function env(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is not set`);
  return v;
}

/** Statuses after which the same JSON-RPC request is sent to the fallback node. */
export function rpcUnavailable(status: number) {
  return status === 429 || status >= 500;
}

// Kamui: every RPC request has a deadline (RPC_TIMEOUT_MS, 30 seconds by default), so a node
// that stops answering fails a request instead of holding it. With RPC_FALLBACK_URL set, a
// request the primary node cannot serve (network error, timeout, 429 or 5xx) is sent once to the
// fallback. Answers are never mixed within one request, and JSON-RPC errors are not retried.
// The API opts out for invoke broadcasts because a fallback refusal cannot establish what
// happened at the primary, even when both saw the same transaction hash.
export function makeProvider({ singleAttempt = false, singleAttemptInvoke = false } = {}) {
  const timeoutMs = Number(process.env.RPC_TIMEOUT_MS ?? 30_000);
  const primary = env('RPC_URL');
  const fallback = singleAttempt ? undefined : process.env.RPC_FALLBACK_URL || undefined;
  const send = (url: RequestInfo | URL, init?: RequestInit, noRedirect = singleAttempt) => fetch(url, {
    ...init,
    ...(noRedirect ? { redirect: 'error' as const } : {}),
    signal: AbortSignal.timeout(timeoutMs),
  });
  return new RpcProvider({
    nodeUrl: primary,
    baseFetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      // starknet.js passes the serialized JSON-RPC request as the fetch body.
      if (singleAttemptInvoke && (typeof init?.body !== 'string' || JSON.parse(init.body).method === 'starknet_addInvokeTransaction')) {
        const answer = await send(input, init, true);
        if (!answer.ok) throw new Error(`RPC broadcast fetch failed (HTTP ${answer.status})`);
        return answer;
      }
      if (!fallback) return send(input, init);
      try {
        const answer = await send(input, init);
        if (!rpcUnavailable(answer.status)) return answer;
      } catch { /* unreachable or timed out: try the fallback */ }
      return send(fallback, init);
    }) as typeof fetch,
  });
}

/** A chain id felt as text: 0x534e5f5345504f4c4941 -> SN_SEPOLIA. */
export function decodeChainId(felt: string): string {
  const hex = BigInt(felt).toString(16);
  return Buffer.from(hex.padStart(hex.length + (hex.length % 2), '0'), 'hex').toString();
}

export async function chainName(provider: RpcProvider) {
  return decodeChainId(await provider.getChainId());
}

/**
 * Kamui: the chain a service runs on, without making start-up depend on the RPC. With CHAIN_ID
 * set (SN_SEPOLIA, SN_MAIN) the service starts at once and `confirmed` checks the node in the
 * background, retrying while it is unreachable; it rejects if the node is on another chain, and
 * the caller must then stop (mainnet rules depend on the chain name). Without CHAIN_ID the node
 * is asked first, as upstream does, and an RPC outage at start-up fails the process.
 */
export async function resolveChain(provider: Pick<RpcProvider, 'getChainId'>, configured = process.env.CHAIN_ID, retryMs = 15_000): Promise<{ chain: string; chainId: string; confirmed: Promise<void> }> {
  if (!configured) {
    const chainId = await provider.getChainId();
    return { chain: decodeChainId(chainId), chainId, confirmed: Promise.resolve() };
  }
  if (!/^[A-Z0-9_]{1,31}$/.test(configured)) throw new Error('CHAIN_ID must be a chain name such as SN_SEPOLIA');
  const chainId = shortStringFelt(configured);
  const confirmed = (async () => {
    while (true) {
      let actual: string;
      try {
        actual = await provider.getChainId();
      } catch {
        await new Promise((resolve) => setTimeout(resolve, retryMs));
        continue;
      }
      if (BigInt(actual) !== BigInt(chainId)) throw new Error(`CHAIN_ID is ${configured} but the node is on ${decodeChainId(actual)}`);
      return;
    }
  })();
  return { chain: configured, chainId, confirmed };
}

/** Waits at most `ms` for `confirmed`. Rejects with CHAIN_UNCONFIRMED on timeout, or with the
 * wrong-chain error. For one-shot jobs, which must not finish before the chain is known. */
export async function confirmChainWithin(confirmed: Promise<void>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('CHAIN_UNCONFIRMED')), ms); });
  try { await Promise.race([confirmed, timeout]); }
  finally { clearTimeout(timer); }
}

/** Stops the process if the node turns out to be on another chain than CHAIN_ID says. */
export function exitOnWrongChain(confirmed: Promise<void>): void {
  confirmed.catch((e) => {
    console.error(JSON.stringify({ ts: new Date().toISOString(), level: 'error', event: 'wrong_chain', detail: (e as Error).message }));
    process.exit(1);
  });
}

/** Sets each KEY=value line in a .env text, replacing the line if KEY is already there. */
export function upsertEnv(text: string, vars: Record<string, string>): string {
  for (const [k, v] of Object.entries(vars)) {
    const line = new RegExp(`^${k}=.*$`, 'm');
    if (line.test(text)) text = text.replace(line, `${k}=${v}`);
    else text = `${text}${text && !text.endsWith('\n') ? '\n' : ''}${k}=${v}\n`;
  }
  return text;
}
