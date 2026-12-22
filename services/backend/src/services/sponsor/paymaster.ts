// SNIP-29 HTTP integration only. AVNU runs unmodified in a separate process; none of its
// implementation is linked, copied or adapted here. See PAYMASTER.md for operational limits.
// The signed payload is decoded by sdk/src/paymaster.ts, which apps with their own paymaster use too.
import {
  OutsideExecutionError,
  decodeOutsideExecution as sdkDecodeOutsideExecution,
  parseOutsideExecution as sdkParseOutsideExecution,
  type OutsideExecutionTypedData,
  type ParseOutsideExecutionOptions,
  type ParsedOutsideExecution,
} from '../../../../../sdk/src/paymaster';
import { HttpError } from '../../http';
import { log } from '../../log';
import { fetchWithTimeout, type Fetch } from '../../net';
import { shortStringFelt } from '../../short-string';

export type SignedOutsideExecution = {
  typedData: OutsideExecutionTypedData;
  signature: string[];
};
export interface SponsoredPaymaster {
  /** Parses the signed payload before budget reservation or a paid operation. */
  prepare(calldata: string[]): SignedOutsideExecution;
  /** No automatic retry: a failed connection may hide a successful submission. */
  execute(account: string, execution: SignedOutsideExecution): Promise<{ transaction_hash: string }>;
}

/** The SDK's decoder with this API's errors: every refusal of a signed payload is a 400 with the decoder's code. */
function decoded<T>(decode: () => T): T {
  try {
    return decode();
  } catch (error) {
    if (error instanceof OutsideExecutionError) throw new HttpError(400, error.code);
    throw error;
  }
}

/**
 * Read the signed Cairo payload's fields without changing its calls, nonce or signature. Pure and
 * cheap, so it runs before any RPC or debit. `anyCaller` (the default) refuses an explicit
 * caller, which an external paymaster can never honour: the preflight estimator and AVNU have
 * different relayers. A check for the local relayer passes false.
 */
export function parseOutsideExecution(calldata: string[], options?: ParseOutsideExecutionOptions): ParsedOutsideExecution {
  return decoded(() => sdkParseOutsideExecution(calldata, options));
}

/**
 * Decode the existing signed Cairo payload into the SNIP-12 typed data the account hashed,
 * without changing its calls, nonce or signature. `anyCaller` as in `parseOutsideExecution`.
 */
export function decodeOutsideExecution(calldata: string[], chainId: string, options?: ParseOutsideExecutionOptions): SignedOutsideExecution {
  const { typedData, signature } = decoded(() => sdkDecodeOutsideExecution(calldata, chainId, options));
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
