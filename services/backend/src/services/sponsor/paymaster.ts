// SNIP-29 HTTP integration only. AVNU runs unmodified in a separate process; none of its
// implementation is linked, copied or adapted here. See PAYMASTER.md for operational limits.
import { OutsideExecutionVersion, outsideExecution, type Call } from 'starknet';
import { HttpError } from '../../http';
import { log } from '../../log';
import { fetchWithTimeout, type Fetch } from '../../net';
import { isOwnerSignature } from '../owner-signature';
import { shortStringFelt } from '../../short-string';

const PRIME = (1n << 251n) + 17n * (1n << 192n) + 1n;
const ANY_CALLER = shortStringFelt('ANY_CALLER');
export type SignedOutsideExecution = {
  typedData: ReturnType<typeof outsideExecution.getTypedData>;
  signature: string[];
};
export interface SponsoredPaymaster {
  /** Parses the signed payload before budget reservation or a paid operation. */
  prepare(calldata: string[]): SignedOutsideExecution;
  /** No automatic retry: a failed connection may hide a successful submission. */
  execute(account: string, execution: SignedOutsideExecution): Promise<{ transaction_hash: string }>;
}

/** The fields of an `execute_from_outside_v2` payload, as the account reads them. */
export type ParsedOutsideExecution = {
  caller: string;
  /** The SNIP-9 nonce: an owner's random felt, or one of a session's reserved nonces. */
  nonce: string;
  executeAfter: bigint;
  executeBefore: bigint;
  calls: Call[];
  signature: string[];
};

/**
 * Read the signed Cairo payload's fields without changing its calls, nonce or signature: the
 * caller, the nonce, the window, the calls (selectors as given) and the signature. Pure and
 * cheap, so it runs before any RPC or debit. `anyCaller` (the default) refuses an explicit
 * caller, which an external paymaster can never honour; a check for the local relayer passes
 * false. The SDK's `outsideExecutionCall` (sdk/src/outside.ts) writes this layout.
 */
export function parseOutsideExecution(calldata: string[], { anyCaller = true }: { anyCaller?: boolean } = {}): ParsedOutsideExecution {
  if (calldata.length > 600 || calldata.some((v) => !/^0x[0-9a-fA-F]{1,64}$/.test(v) || BigInt(v) >= PRIME)) throw new HttpError(400, 'BAD_CALLDATA');
  let offset = 0;
  const take = () => {
    const value = calldata[offset++];
    if (value === undefined) throw new HttpError(400, 'BAD_CALLDATA');
    return value;
  };
  const count = () => {
    const value = BigInt(take());
    if (value > BigInt(calldata.length - offset)) throw new HttpError(400, 'BAD_CALLDATA');
    return Number(value);
  };
  const caller = take();
  // The preflight estimator and AVNU have different relayers. An explicit caller would
  // either fail the preflight or fail later at the paymaster, so require ANY_CALLER.
  if (anyCaller && BigInt(caller) !== BigInt(ANY_CALLER)) throw new HttpError(400, 'PAYMASTER_CALLER_MUST_BE_ANY');
  const nonce = take();
  const executeAfter = BigInt(take());
  const executeBefore = BigInt(take());
  if (executeAfter > BigInt(Number.MAX_SAFE_INTEGER) || executeBefore > BigInt(Number.MAX_SAFE_INTEGER) || executeBefore <= executeAfter) throw new HttpError(400, 'BAD_OUTSIDE_WINDOW');
  const calls: Call[] = [];
  const n = count();
  for (let i = 0; i < n; i++) {
    const contractAddress = take();
    const entrypoint = take();
    const size = count();
    const data = calldata.slice(offset, offset + size);
    offset += size;
    calls.push({ contractAddress, entrypoint, calldata: data });
  }
  const signature = Array.from({ length: count() }, take);
  // An owner's `[r, s]`, a session's four felts, or an owner envelope of any kind.
  if (offset !== calldata.length || (![2, 4].includes(signature.length) && !isOwnerSignature(signature))) throw new HttpError(400, 'BAD_CALLDATA');
  return { caller, nonce, executeAfter, executeBefore, calls, signature };
}

/**
 * Decode the existing signed Cairo payload into the SNIP-12 typed data the account hashed,
 * without changing its calls, nonce or signature. `anyCaller` as in `parseOutsideExecution`.
 */
export function decodeOutsideExecution(calldata: string[], chainId: string, options: { anyCaller?: boolean } = {}): SignedOutsideExecution {
  const { caller, nonce, executeAfter: after, executeBefore: before, calls, signature } = parseOutsideExecution(calldata, options);
  const typedData = outsideExecution.getTypedData(chainId as Parameters<typeof outsideExecution.getTypedData>[0],
      { caller, execute_after: Number(after), execute_before: Number(before) }, nonce, calls, OutsideExecutionVersion.V2);
  // getTypedData hashes entrypoint names. Here the Cairo payload already holds selectors;
  // retain those values instead of hashing their hexadecimal spelling a second time.
  (typedData.message as { Calls: { Selector: string }[] }).Calls.forEach((call, index) => { call.Selector = calls[index]!.entrypoint; });
  // AVNU's felt decoder requires hex strings, including these u128 time bounds.
  // This changes their JSON representation, not the signed numeric values.
  const message = typedData.message as Record<string, unknown>;
  message['Execute After'] = `0x${after.toString(16)}`;
  message['Execute Before'] = `0x${before.toString(16)}`;
  return { typedData, signature };
}

export function avnuPaymaster(options: { url: string; chainId: string; apiKey?: string; timeoutMs?: number; send?: Fetch }): SponsoredPaymaster {
  const url = new URL(options.url);
  if (url.username || url.password || url.search || url.hash) throw new Error('PAYMASTER_URL must not contain credentials, query parameters or a fragment');
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1', 'paymaster'].includes(url.hostname))) throw new Error('PAYMASTER_URL must use HTTPS (HTTP is allowed for the local paymaster)');
  return {
    prepare: (calldata) => decodeOutsideExecution(calldata, options.chainId),
    async execute(account, execution) {
      // The sponsored mode adds no token payment or extra user call. In particular, do not
      // ask buildTransaction for a different nonce: session nonces live in a reserved range.
      const id = crypto.randomUUID();
      let response: Response;
      let body: any;
      try {
        response = await fetchWithTimeout(url.toString(), {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...(options.apiKey ? { 'x-paymaster-api-key': options.apiKey } : {}) },
          body: JSON.stringify({ jsonrpc: '2.0', id, method: 'paymaster_executeTransaction', params: {
            transaction: { type: 'invoke', invoke: { user_address: account, typed_data: execution.typedData, signature: execution.signature } },
            parameters: { version: '0x1', fee_mode: { mode: 'sponsored' } },
          } }),
        }, options.timeoutMs ?? 30_000, async (url, init) => {
          const received = await (options.send ?? fetch)(url, init);
          // Reading the body belongs inside the deadline too: headers alone are not a reply.
          body = await received.json().catch(() => null);
          return received;
        });
      } catch { throw new HttpError(502, 'PAYMASTER_SUBMISSION_UNCERTAIN'); }
      // Never echo errors, bodies or the endpoint (they may include credentials/calldata).
      if (!response.ok || !body || body.jsonrpc !== '2.0' || body.id !== id || body.error || !/^0x[0-9a-fA-F]{1,64}$/.test(body.result?.transaction_hash ?? '')) {
        log('warn', 'paymaster_response_rejected', { status: response.status, rpc_code: Number.isSafeInteger(body?.error?.code) ? body.error.code : null });
        throw new HttpError(502, 'PAYMASTER_SUBMISSION_UNCERTAIN');
      }
      return { transaction_hash: body.result.transaction_hash };
    },
  };
}

/**
 * Disabled by default. Sepolia needs only PAYMASTER_URL. Any other chain also needs
 * PAYMASTER_MAINNET=enabled, an explicit operator decision taken after the external spending
 * controls (FUNDING.md) and an end-to-end run on that chain; see PAYMASTER.md.
 */
export function paymasterFromEnvironment(chainId: string, env: Record<string, string | undefined> = process.env): SponsoredPaymaster | undefined {
  if (!env.PAYMASTER_URL) return undefined;
  if (env.PAYMASTER_MAINNET !== undefined && env.PAYMASTER_MAINNET !== 'enabled') throw new Error('PAYMASTER_MAINNET must be "enabled" or unset');
  if (chainId !== shortStringFelt('SN_SEPOLIA') && env.PAYMASTER_MAINNET !== 'enabled') throw new Error('AVNU sponsorship is enabled only on Sepolia unless PAYMASTER_MAINNET=enabled');
  return avnuPaymaster({ url: env.PAYMASTER_URL, chainId, apiKey: env.PAYMASTER_API_KEY });
}
