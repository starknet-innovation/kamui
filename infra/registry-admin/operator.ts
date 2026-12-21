/** Manual operator signing. Read-only RPC + Cloud KMS signatures; deliberately no broadcast method. */
import { hash, CallData, stark, transaction, type Call, type InvocationsSignerDetails, type DeployAccountSignerDetails } from 'starknet';
import { constants as fsConstants } from 'node:fs';
import { open, lstat } from 'node:fs/promises';
import { dirname, isAbsolute } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { KmsK1Signer, type K1Provider, type Review } from './signer';
import { GCP_KEY_VERSION, gcpKmsProvider, tokenModeFromEnv } from './gcp-kms';
import { CHAIN_ID, MAINNET_PINS, SEPOLIA_REHEARSAL_PINS, decodeMainnetCalls, describeMainnetCalls, parseNetwork, pinsFor,
  type DecodedCall, type IssuerName, type MainnetPins, type Network } from './networks';

const FIELD = (1n << 251n) + 17n * (1n << 192n) + 1n;
/** v1: Sepolia only, no `network` field (kept so existing private inputs still parse). */
const SCHEMA = 'kamui.kms-operator.v1';
/** v2: `network` is required and explicit; the only schema that can express mainnet. */
const SCHEMA_V2 = 'kamui.kms-operator.v2';
const LIMIT = 256 * 1024;
export type ReadMethod = 'starknet_chainId' | 'starknet_getBlockWithTxHashes'
  | 'starknet_getClassHashAt' | 'starknet_getNonce' | 'starknet_call' | 'starknet_getClass';
export interface ReadRpc { request(method: ReadMethod, params: Record<string, unknown>): Promise<unknown>; }
export class OperatorRpcError extends Error {
  constructor(readonly code: number) { super('OPERATOR_RPC_FAILED'); }
}
type WireBounds = Record<'l1_gas' | 'l2_gas' | 'l1_data_gas', { max_amount: string; max_price_per_unit: string }>;
export type OperatorInvokeDetails = Omit<InvocationsSignerDetails, 'resourceBounds'> & { resourceBounds: WireBounds };
export type OperatorDeployDetails = Omit<DeployAccountSignerDetails, 'resourceBounds'> & { resourceBounds: WireBounds };
export interface OperatorInput {
  schema: typeof SCHEMA | typeof SCHEMA_V2;
  /** Always set after parsing: v1 inputs are Sepolia, v2 inputs say which network explicitly. */
  network: Network;
  /** Required and always `gcp`: `keyId` is the Cloud KMS key version name. */
  provider: 'gcp'; keyId: string; publicKey: string;
  accountAddress: string; classHash: string; maxFeeFri: string; rpcUrl: string;
  transaction: { kind: 'invoke'; calls: Call[]; details: OperatorInvokeDetails }
    | { kind: 'deploy'; details: OperatorDeployDetails };
}
export interface Observation { blockHash: string; chainId: string; account: string; classHash: string; nonce: string; }
export interface SignedArtifact {
  schema: 'kamui.kms-signed.v1'; kind: 'invoke' | 'deploy'; transactionHash: string;
  signature: string[]; account: string; classHash: string; chainId: string;
  transaction: OperatorInput['transaction']; observation: Observation;
}
/**
 * The exact JSON-RPC request for a signed transaction. This tooling never sends it. A real (version 3)
 * signature gives a `starknet_add*Transaction` body; a query-version signature can never be
 * submitted, so it gives a validation-enabled `starknet_estimateFee` body instead.
 */
export interface BroadcastRequest {
  jsonrpc: '2.0'; id: 1;
  method: 'starknet_addInvokeTransaction' | 'starknet_addDeployAccountTransaction' | 'starknet_estimateFee';
  params: Record<string, unknown>;
}
const QUERY_VERSION = (1n << 128n) + 3n;
export function isQueryVersion(version: unknown): boolean {
  try { return BigInt(version as string) === QUERY_VERSION; } catch { return false; }
}
/**
 * Mainnet signature output, a different schema from v1 so no v1 consumer takes it for a Sepolia
 * artifact; `unsentRequest` is for the operator to send by hand after the checks in the runbook: a
 * `starknet_add*Transaction` for a real signature, a `starknet_estimateFee` for a query-version one.
 */
export interface MainnetSignedArtifact extends Omit<SignedArtifact, 'schema'> {
  schema: 'kamui.kms-signed.v2'; network: Network; unsentRequest: BroadcastRequest;
}
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('OPERATOR_INPUT_INVALID');
  return value as Record<string, unknown>;
}
function keys(value: Record<string, unknown>, required: string[], optional: string[] = []) {
  if (required.some(key => !Object.hasOwn(value, key))
    || Object.keys(value).some(key => !required.includes(key) && !optional.includes(key)))
    throw new Error('OPERATOR_INPUT_INVALID');
}
function text(value: unknown): string {
  if (typeof value !== 'string' || value.length > 4096 || /[\x00-\x1f\x7f]/.test(value))
    throw new Error('OPERATOR_INPUT_INVALID');
  return value;
}
function numberString(value: unknown, max = FIELD, nonzero = false): string {
  const str = text(value);
  if (!/^(?:0x[0-9a-fA-F]+|0|[1-9][0-9]*)$/.test(str)) throw new Error('OPERATOR_INPUT_INVALID');
  const n = BigInt(str);
  if (n < 0n || n >= max || (nonzero && n === 0n)) throw new Error('OPERATOR_INPUT_INVALID');
  return str;
}
function calldata(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > 16384) throw new Error('OPERATOR_INPUT_INVALID');
  return value.map(n => numberString(n));
}
function details(raw: unknown, kind: 'invoke' | 'deploy', network: Network): Record<string, unknown> {
  const item = object(raw);
  const common = ['chainId', 'version', 'nonce', 'tip', 'resourceBounds', 'paymasterData',
    'accountDeploymentData', 'nonceDataAvailabilityMode', 'feeDataAvailabilityMode'];
  keys(item, [...common, ...(kind === 'invoke' ? ['walletAddress', 'cairoVersion']
    : ['contractAddress', 'classHash', 'addressSalt', 'constructorCalldata'])]);
  for (const name of ['chainId', 'version', 'nonce']) numberString(item[name]);
  numberString(item.tip, 1n << 64n);
  if (BigInt(item.chainId as string) !== BigInt(CHAIN_ID[network])
    || ![3n, (1n << 128n) + 3n].includes(BigInt(item.version as string)))
    throw new Error('OPERATOR_DOMAIN_INVALID');
  if (item.nonceDataAvailabilityMode !== 'L1' || item.feeDataAvailabilityMode !== 'L1')
    throw new Error('OPERATOR_INPUT_INVALID');
  // This manual registry tool intentionally excludes paymasters and deployment/proof extensions.
  if (calldata(item.paymasterData).length || calldata(item.accountDeploymentData).length)
    throw new Error('OPERATOR_INPUT_INVALID');
  const bounds = object(item.resourceBounds);
  keys(bounds, ['l1_gas', 'l2_gas', 'l1_data_gas']);
  for (const name of ['l1_gas', 'l2_gas', 'l1_data_gas']) {
    const bound = object(bounds[name]); keys(bound, ['max_amount', 'max_price_per_unit']);
    numberString(bound.max_amount, 1n << 64n); numberString(bound.max_price_per_unit, 1n << 128n);
  }
  if (kind === 'invoke') {
    numberString(item.walletAddress, FIELD, true);
    if (item.cairoVersion !== '1') throw new Error('OPERATOR_INPUT_INVALID');
  } else {
    numberString(item.contractAddress, FIELD, true); numberString(item.classHash, FIELD, true);
    numberString(item.addressSalt);
    if (calldata(item.constructorCalldata).length !== 4 || BigInt(item.nonce as string) !== 0n)
      throw new Error('OPERATOR_INPUT_INVALID');
  }
  return item;
}
/** The input's network: v1 means Sepolia, v2 names it and mainnet requires Cloud KMS. */
function inputNetwork(data: Record<string, unknown>): Network {
  if (data.schema === SCHEMA) {
    // v1 predates mainnet: it means Sepolia. A `network` key is tolerated only as 'sepolia' (re-parsing).
    if (Object.hasOwn(data, 'network') && data.network !== 'sepolia') throw new Error('OPERATOR_INPUT_INVALID');
    return 'sepolia';
  }
  if (data.schema !== SCHEMA_V2) throw new Error('OPERATOR_INPUT_INVALID');
  let network: Network;
  try { network = parseNetwork(data.network); } catch { throw new Error('OPERATOR_NETWORK_REQUIRED'); }
  if (network === 'mainnet' && data.provider !== 'gcp') throw new Error('OPERATOR_INPUT_INVALID');
  return network;
}
/** HTTPS, or plain HTTP to a loopback host; never credentials or a fragment. */
function checkRpcUrl(value: unknown) {
  const url = new URL(text(value));
  if (url.username || url.password || url.hash || !(url.protocol === 'https:'
    || (url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))))
    throw new Error('OPERATOR_RPC_URL_INVALID');
}
function checkCalls(calls: unknown) {
  if (!Array.isArray(calls) || calls.length < 1 || calls.length > 64) throw new Error('OPERATOR_INPUT_INVALID');
  for (const rawCall of calls) {
    const call = object(rawCall); keys(call, ['contractAddress', 'entrypoint', 'calldata']);
    numberString(call.contractAddress, FIELD, true);
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(text(call.entrypoint))) throw new Error('OPERATOR_INPUT_INVALID');
    calldata(call.calldata);
  }
}
function checkTransaction(raw: unknown, network: Network) {
  const tx = object(raw);
  if (tx.kind !== 'invoke' && tx.kind !== 'deploy') throw new Error('OPERATOR_INPUT_INVALID');
  keys(tx, tx.kind === 'invoke' ? ['kind', 'calls', 'details'] : ['kind', 'details']);
  details(tx.details, tx.kind, network);
  if (tx.kind === 'invoke') checkCalls(tx.calls);
}
/** Exact schema rejects secret-key fields and arbitrary RPC/transaction extensions at every level. */
export function parseOperatorInput(raw: unknown): OperatorInput {
  const data = object(raw);
  const network = inputNetwork(data);
  const common = ['schema', 'keyId', 'publicKey', 'accountAddress', 'classHash', 'maxFeeFri', 'rpcUrl', 'transaction',
    ...(data.schema === SCHEMA_V2 ? ['network'] : [])];
  const optional = data.schema === SCHEMA ? ['network'] : [];
  // Cloud KMS is the only provider. The field stays required so an input written for the removed
  // AWS provider (no `provider`, a `region`) is refused, never reread as a Cloud KMS input.
  if (data.provider !== 'gcp') throw new Error('OPERATOR_INPUT_INVALID');
  keys(data, [...common, 'provider'], optional);
  if (!GCP_KEY_VERSION.test(text(data.keyId))) throw new Error('OPERATOR_INPUT_INVALID');
  text(data.publicKey);
  numberString(data.accountAddress, FIELD, true); numberString(data.classHash, FIELD, true);
  numberString(data.maxFeeFri, 1n << 256n, true);
  checkRpcUrl(data.rpcUrl);
  checkTransaction(data.transaction, network);
  return { ...structuredClone(data), network } as unknown as OperatorInput;
}
/** A response body as strict UTF-8, refused past `limit` bytes whatever `content-length` says. */
async function boundedText(response: Response, limit: number): Promise<string> {
  if (!response.ok || Number(response.headers.get('content-length') || 0) > limit || !response.body) throw new Error();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = []; let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) { await reader.cancel(); throw new Error(); }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
}
export class HttpReadRpc implements ReadRpc {
  private id = 0;
  constructor(private readonly url: string, private readonly send: typeof fetch = fetch) {}
  async request(method: ReadMethod, params: Record<string, unknown>): Promise<unknown> {
    // Runtime guard as well as TypeScript: this transport cannot submit transactions.
    if (!['starknet_chainId', 'starknet_getBlockWithTxHashes', 'starknet_getClassHashAt',
      'starknet_getNonce', 'starknet_call', 'starknet_getClass'].includes(method))
      throw new Error('OPERATOR_RPC_METHOD_FORBIDDEN');
    const id = ++this.id;
    try {
      const response = await this.send(this.url, { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id, method, params }), redirect: 'error',
        signal: AbortSignal.timeout(15_000) });
      const data = object(JSON.parse(await boundedText(response, 4 * 1024 * 1024)));
      if (data.id !== id || data.jsonrpc !== '2.0') throw new Error();
      if (data.error) {
        const error = object(data.error);
        throw new OperatorRpcError(Number.isInteger(error.code) ? error.code as number : -1);
      }
      if (!Object.hasOwn(data, 'result')) throw new Error();
      return data.result;
    } catch (error) {
      if (error instanceof OperatorRpcError) throw error;
      throw new Error('OPERATOR_RPC_FAILED');
    }
  }
}
/** Where each issuer publishes its signing keys. The operator tool fetches nothing else over plain HTTPS GET. */
export const ISSUER_JWKS_URL: Readonly<Record<IssuerName, string>> = {
  Google: 'https://www.googleapis.com/oauth2/v3/certs', Apple: 'https://appleid.apple.com/auth/keys',
};
/** An issuer's published JWKS document, parsed. Injectable so tests use fixtures. */
export interface IssuerKeys { jwks(issuer: IssuerName): Promise<unknown>; }
export class HttpIssuerKeys implements IssuerKeys {
  constructor(private readonly send: typeof fetch = fetch) {}
  async jwks(issuer: IssuerName): Promise<unknown> {
    // Runtime guard as well as TypeScript: only the two fixed URLs, no redirect, no request body.
    if (!Object.hasOwn(ISSUER_JWKS_URL, issuer)) throw new Error('OPERATOR_JWK_UNAVAILABLE');
    try {
      const response = await this.send(ISSUER_JWKS_URL[issuer], { method: 'GET', headers: { accept: 'application/json' },
        redirect: 'error', signal: AbortSignal.timeout(15_000) });
      return JSON.parse(await boundedText(response, 256 * 1024));
    } catch { throw new Error('OPERATOR_JWK_UNAVAILABLE'); }
  }
}
/**
 * Every decoded `set_key` must carry the modulus its issuer publishes now under that kid, as an
 * RS256 signing key with e = 65537 (the same eligibility as the planner and the rotator). The
 * documents are fetched once per issuer per call. Without a source, or when one cannot be read:
 * `OPERATOR_JWK_UNAVAILABLE`. A kid the issuer does not publish exactly once, or any other
 * modulus: `OPERATOR_JWK_MISMATCH`. Returns one line per key for the review.
 */
export async function assertIssuerKeys(decoded: DecodedCall[], issuers?: IssuerKeys): Promise<string[]> {
  const published = new Map<IssuerName, unknown[]>(), lines: string[] = [];
  for (const call of decoded) {
    if (call.entrypoint !== 'set_key') continue;
    if (!published.has(call.issuer)) {
      let keys: unknown;
      try { keys = object(await issuers!.jwks(call.issuer)).keys; } catch { throw new Error('OPERATOR_JWK_UNAVAILABLE'); }
      if (!Array.isArray(keys)) throw new Error('OPERATOR_JWK_UNAVAILABLE');
      published.set(call.issuer, keys);
    }
    const matches = published.get(call.issuer)!.filter(key => !!key && typeof key === 'object'
      && (key as { kid?: unknown }).kid === call.kid) as Record<string, unknown>[];
    const key = matches[0];
    if (matches.length !== 1 || key.kty !== 'RSA' || key.e !== 'AQAB' || key.alg !== 'RS256' || key.use !== 'sig'
      || typeof key.n !== 'string' || !/^[A-Za-z0-9_-]+$/.test(key.n)
      || Buffer.from(key.n, 'base64url').toString('base64url') !== call.modulus.n) throw new Error('OPERATOR_JWK_MISMATCH');
    lines.push(`${call.issuer} kid ${JSON.stringify(call.kid)}: modulus equals the RS256 key published at ${ISSUER_JWKS_URL[call.issuer]}`);
  }
  return lines;
}
function equalNumber(actual: unknown, expected: string): boolean {
  try { return BigInt(numberString(actual)) === BigInt(expected); } catch { return false; }
}
/** One accepted snapshot; no pending-state or continuing-custody guarantee. */
export function canonicalClassHash(raw: any): string {
  const abi = typeof raw?.abi === 'string' ? JSON.parse(raw.abi) : raw?.abi;
  if (!Array.isArray(abi)) throw new Error('OPERATOR_CLASS_MISMATCH');
  return hash.computeContractClassHash({ ...raw, abi });
}
export async function preflight(input: OperatorInput, rpc: ReadRpc, mainnetPins: MainnetPins = MAINNET_PINS,
  issuers?: IssuerKeys, sepoliaPins: MainnetPins = SEPOLIA_REHEARSAL_PINS): Promise<Observation> {
  // Offline pin check only: the GCP provider is lazy and this one can never obtain a token.
  const offline = gcpKmsProvider(input.keyId, { tokenSource: async () => { throw new Error('KMS_TOKEN_UNAVAILABLE'); } });
  const pinned = new KmsK1Signer(offline, { ...input, maxFeeFri: BigInt(input.maxFeeFri), approve: async () => false },
    { mainnetPins, sepoliaPins });
  // The pinned call allowlist and decoding (mainnet, or the Sepolia rehearsal admin) are checked here
  // too, so `check` fails before anyone reviews a hash; then every `set_key` is compared with what its
  // issuer publishes right now.
  const pins = pinsFor(input.network, input.accountAddress, mainnetPins, sepoliaPins);
  if (pins && input.transaction.kind === 'invoke')
    await assertIssuerKeys(decodeMainnetCalls(input.transaction.calls, pins), issuers);
  const expected = pinned.constructorCalldata();
  if (input.transaction.kind === 'invoke' && !equalNumber(input.transaction.details.walletAddress, input.accountAddress))
    throw new Error('OPERATOR_ACCOUNT_MISMATCH');
  const chainId = await rpc.request('starknet_chainId', {});
  if (!equalNumber(chainId, CHAIN_ID[input.network])) throw new Error('OPERATOR_CHAIN_MISMATCH');
  const block = object(await rpc.request('starknet_getBlockWithTxHashes', { block_id: 'latest' }));
  const blockHash = numberString(block.block_hash, FIELD, true);
  if (!['ACCEPTED_ON_L1', 'ACCEPTED_ON_L2'].includes(String(block.status))) throw new Error('OPERATOR_BLOCK_INVALID');
  const block_id = { block_hash: blockHash };
  const address = { block_id, contract_address: input.accountAddress };
  const tx = input.transaction;
  if (tx.kind === 'invoke') {
    const classHash = await rpc.request('starknet_getClassHashAt', address);
    if (!equalNumber(classHash, input.classHash)) throw new Error('OPERATOR_CLASS_MISMATCH');
    const key = await rpc.request('starknet_call', { block_id, request: {
      contract_address: input.accountAddress, entry_point_selector: hash.getSelectorFromName('get_public_key'), calldata: [],
    } });
    if (!Array.isArray(key) || key.length !== 4 || key.some((v, i) => !equalNumber(v, expected[i])))
      throw new Error('OPERATOR_PUBLIC_KEY_MISMATCH');
    const nonce = await rpc.request('starknet_getNonce', address);
    if (!equalNumber(nonce, String(tx.details.nonce))) throw new Error('OPERATOR_NONCE_MISMATCH');
    return { blockHash, chainId: String(chainId), account: input.accountAddress, classHash: input.classHash, nonce: String(nonce) };
  }
  const compiled = CallData.compile(tx.details.constructorCalldata);
  const predicted = hash.calculateContractAddressFromHash(tx.details.addressSalt, input.classHash, compiled, 0);
  if (!equalNumber(predicted, input.accountAddress) || !equalNumber(tx.details.contractAddress, input.accountAddress)
    || !equalNumber(tx.details.classHash, input.classHash) || compiled.length !== 4
    || compiled.some((value, i) => !equalNumber(value, expected[i]))) throw new Error('OPERATOR_DEPLOYMENT_MISMATCH');
  // Only the protocol's exact CONTRACT_NOT_FOUND response establishes absence; no other error does.
  try {
    await rpc.request('starknet_getClassHashAt', address);
  } catch (error) {
    if (!(error instanceof OperatorRpcError && error.code === 20)) throw error;
    const declared = await rpc.request('starknet_getClass', { block_id, class_hash: input.classHash });
    try {
      if (!equalNumber(canonicalClassHash(declared), input.classHash))
        throw new Error();
    } catch { throw new Error('OPERATOR_CLASS_MISMATCH'); }
    return { blockHash, chainId: String(chainId), account: input.accountAddress, classHash: input.classHash, nonce: '0' };
  }
  throw new Error('OPERATOR_ACCOUNT_ALREADY_DEPLOYED');
}
export async function reviewAndSign(raw: OperatorInput, dependencies: {
  rpc: ReadRpc; kms: K1Provider; confirm: (review: Review) => Promise<boolean>;
  /** Required for a mainnet `set_key`: the issuers' published keys (`HttpIssuerKeys` in production). */
  issuers?: IssuerKeys;
  /** Tests only. */
  mainnetPins?: MainnetPins;
  /** Tests only. */
  sepoliaPins?: MainnetPins;
}): Promise<SignedArtifact | MainnetSignedArtifact> {
  const input = parseOperatorInput(raw);
  const pins = dependencies.mainnetPins ?? MAINNET_PINS, sepoliaPins = dependencies.sepoliaPins ?? SEPOLIA_REHEARSAL_PINS;
  let observation = await preflight(input, dependencies.rpc, pins, dependencies.issuers, sepoliaPins);
  let signedReview: Review | undefined;
  const signer = new KmsK1Signer(dependencies.kms, { ...input, maxFeeFri: BigInt(input.maxFeeFri),
    approve: async review => {
      // Compare every `set_key` with its issuer once more right before the prompt, and say so in the review.
      const issuerCheck = (review.decoded ?? []).some(call => call.entrypoint === 'set_key')
        ? await assertIssuerKeys(review.decoded!, dependencies.issuers) : undefined;
      if (await dependencies.confirm({ ...structuredClone(review), ...(issuerCheck ? { issuerCheck } : {}) }) !== true) return false;
      // The operator may have left the prompt open: check again immediately before KMS access.
      observation = await preflight(input, dependencies.rpc, pins, dependencies.issuers, sepoliaPins);
      signedReview = structuredClone(review);
      return true;
    } }, { mainnetPins: pins, sepoliaPins });
  const tx = input.transaction;
  // JSON fee bounds are strings; starknet.js hash helpers require bigint resource bounds.
  const bounds = tx.details.resourceBounds;
  const resourceBounds = {
    l1_gas: { max_amount: BigInt(bounds.l1_gas.max_amount), max_price_per_unit: BigInt(bounds.l1_gas.max_price_per_unit) },
    l2_gas: { max_amount: BigInt(bounds.l2_gas.max_amount), max_price_per_unit: BigInt(bounds.l2_gas.max_price_per_unit) },
    l1_data_gas: { max_amount: BigInt(bounds.l1_data_gas.max_amount), max_price_per_unit: BigInt(bounds.l1_data_gas.max_price_per_unit) },
  };
  const signature = tx.kind === 'invoke' ? await signer.signTransaction(tx.calls, { ...tx.details, resourceBounds })
    : await signer.signDeployAccountTransaction({ ...tx.details, resourceBounds });
  if (!signedReview || !Array.isArray(signature) || signature.length !== 4) throw new Error('OPERATOR_SIGNATURE_INVALID');
  const signed: SignedArtifact = { schema: 'kamui.kms-signed.v1', kind: tx.kind, transactionHash: signedReview.hash,
    signature: signature as string[], account: input.accountAddress, classHash: input.classHash,
    chainId: signedReview.chainId, transaction: tx, observation };
  // A pinned signature (mainnet, or the Sepolia rehearsal admin) is submitted by hand, as the runbook
  // says: v2, with the unsent request. The legacy Sepolia path keeps v1.
  if (!pinsFor(input.network, input.accountAddress, pins, sepoliaPins)) return signed;
  return { ...signed, schema: 'kamui.kms-signed.v2', network: input.network,
    unsentRequest: broadcastRequest(input, signedReview.hash, signature as string[]) };
}
const hex = (value: string | bigint | number) => `0x${BigInt(value).toString(16)}`;
/**
 * Builds (never sends) the JSON-RPC request for a signed transaction, and recomputes the hash from
 * the request's own fields so the body cannot drift from what KMS signed.
 */
export function broadcastRequest(input: OperatorInput, transactionHash: string, signature: string[]): BroadcastRequest {
  const tx = input.transaction, details = tx.details;
  const b = details.resourceBounds;
  const bounds = {
    l1_gas: { max_amount: BigInt(b.l1_gas.max_amount), max_price_per_unit: BigInt(b.l1_gas.max_price_per_unit) },
    l2_gas: { max_amount: BigInt(b.l2_gas.max_amount), max_price_per_unit: BigInt(b.l2_gas.max_price_per_unit) },
    l1_data_gas: { max_amount: BigInt(b.l1_data_gas.max_amount), max_price_per_unit: BigInt(b.l1_data_gas.max_price_per_unit) },
  };
  const common = { ...details, resourceBounds: bounds,
    nonceDataAvailabilityMode: stark.intDAM(details.nonceDataAvailabilityMode),
    feeDataAvailabilityMode: stark.intDAM(details.feeDataAvailabilityMode) };
  const resource_bounds = Object.fromEntries(Object.entries(bounds).map(([name, bound]) =>
    [name, { max_amount: hex(bound.max_amount), max_price_per_unit: hex(bound.max_price_per_unit) }]));
  const wire = { version: hex(details.version), nonce: hex(details.nonce), signature: signature.map(hex), resource_bounds,
    tip: hex(details.tip), paymaster_data: [], nonce_data_availability_mode: 'L1', fee_data_availability_mode: 'L1' };
  const query = isQueryVersion(details.version);
  const estimate = (body: Record<string, unknown>): BroadcastRequest => ({ jsonrpc: '2.0', id: 1, method: 'starknet_estimateFee',
    params: { request: [body], simulation_flags: [], block_id: 'latest' } });
  let computed: string, request: BroadcastRequest;
  if (tx.kind === 'invoke') {
    const compiled = transaction.getExecuteCalldata(tx.calls, '1');
    computed = hash.calculateInvokeTransactionHash({ ...common, senderAddress: input.accountAddress, compiledCalldata: compiled });
    const body = { ...wire, type: 'INVOKE', sender_address: hex(input.accountAddress), calldata: compiled.map(hex), account_deployment_data: [] };
    request = query ? estimate(body) : { jsonrpc: '2.0', id: 1, method: 'starknet_addInvokeTransaction', params: { invoke_transaction: body } };
  } else {
    const compiled = CallData.compile(tx.details.constructorCalldata);
    computed = hash.calculateDeployAccountTransactionHash({ ...common, contractAddress: tx.details.contractAddress,
      classHash: tx.details.classHash, salt: tx.details.addressSalt, compiledConstructorCalldata: compiled });
    const body = { ...wire, type: 'DEPLOY_ACCOUNT', class_hash: hex(input.classHash), contract_address_salt: hex(tx.details.addressSalt),
      constructor_calldata: compiled.map(hex) };
    request = query ? estimate(body) : { jsonrpc: '2.0', id: 1, method: 'starknet_addDeployAccountTransaction', params: { deploy_account_transaction: body } };
  }
  if (BigInt(computed) !== BigInt(transactionHash) || signature.length !== 4) throw new Error('OPERATOR_SIGNATURE_INVALID');
  return request;
}

/** Private, operator-owned settings that the planner's public output does not carry. */
export interface MainnetBase {
  schema: 'kamui.kms-operator-base.v1'; network: Network; provider: 'gcp';
  keyId: string; maxFeeFri: string; rpcUrl: string;
}
/**
 * Turns one KMS-admin step (C1 or C2) of the read-only planner's `--json` output
 * (services/backend/src/scripts/plan-mainnet-registry.ts) into a v2 mainnet operator input, then
 * runs the normal preflight against the live chain. The nonce comes from the planner, which read
 * it from the chain, and preflight re-reads it: a mismatch means the plan is stale
 * (`OPERATOR_NONCE_MISMATCH`, re-run the planner). The hash this input will sign must equal the
 * planner's `kmsSignsHash`, so the planner and the signer agree on the digest before KMS is involved.
 * That comparison only shows the plan is self-consistent (both values come from the same file), so
 * the calls are also decoded strictly and every `set_key` is compared with its issuer's published key.
 * Reads only; no KMS access, nothing signed or sent.
 */
export async function prepareMainnetInput(rawPlan: unknown, rawBase: unknown, step: 'C1' | 'C2', rpc: ReadRpc,
  mainnetPins: MainnetPins = MAINNET_PINS, issuers?: IssuerKeys): Promise<OperatorInput> {
  return preparePinnedInput('mainnet', mainnetPins, rawPlan, rawBase, step, rpc, issuers);
}
/**
 * The same for the Sepolia dress rehearsal: the planner run with `--network sepolia`, the rehearsal
 * pins, and a base file with `"network": "sepolia"`. Every check of `prepareMainnetInput` applies.
 */
export async function prepareSepoliaRehearsalInput(rawPlan: unknown, rawBase: unknown, step: 'C1' | 'C2', rpc: ReadRpc,
  sepoliaPins: MainnetPins = SEPOLIA_REHEARSAL_PINS, issuers?: IssuerKeys): Promise<OperatorInput> {
  return preparePinnedInput('sepolia', sepoliaPins, rawPlan, rawBase, step, rpc, issuers);
}
async function preparePinnedInput(network: Network, mainnetPins: MainnetPins, rawPlan: unknown, rawBase: unknown,
  step: 'C1' | 'C2', rpc: ReadRpc, issuers?: IssuerKeys): Promise<OperatorInput> {
  const base = object(rawBase);
  keys(base, ['schema', 'network', 'provider', 'keyId', 'maxFeeFri', 'rpcUrl']);
  if (base.schema !== 'kamui.kms-operator-base.v1' || base.network !== network || base.provider !== 'gcp')
    throw new Error('OPERATOR_INPUT_INVALID');
  if (step !== 'C1' && step !== 'C2') throw new Error('OPERATOR_USAGE');
  const plan = object(rawPlan);
  const addresses = object(plan.addresses), planNetwork = object(plan.network);
  if (!equalNumber(planNetwork.chainId, CHAIN_ID[network]) || !equalNumber(addresses.kmsAdmin, mainnetPins.account)
    || !equalNumber(addresses.registry, mainnetPins.registry)
    || String(addresses.kmsAdminPublicKey).toLowerCase() !== mainnetPins.publicKey.toLowerCase())
    throw new Error('OPERATOR_PLAN_INVALID');
  if (!Array.isArray(plan.transactions)) throw new Error('OPERATOR_PLAN_INVALID');
  const matches = plan.transactions.filter(t => object(t).id === step);
  if (matches.length !== 1) throw new Error('OPERATOR_PLAN_INVALID');
  const planned = object(matches[0]);
  if (!equalNumber(planned.sender, mainnetPins.account) || !Array.isArray(planned.calls) || planned.calls.length === 0
    || !planned.bounds || typeof planned.kmsSignsHash !== 'string' || !/^0x[0-9a-f]+$/i.test(planned.kmsSignsHash))
    throw new Error('OPERATOR_PLAN_NOT_READY');
  const bounds = object(planned.bounds);
  const input = parseOperatorInput({
    schema: SCHEMA_V2, network, provider: 'gcp', keyId: base.keyId,
    publicKey: mainnetPins.publicKey, accountAddress: mainnetPins.account, classHash: mainnetPins.classHash,
    maxFeeFri: base.maxFeeFri, rpcUrl: base.rpcUrl,
    transaction: { kind: 'invoke',
      calls: planned.calls.map(c => { const call = object(c);
        return { contractAddress: call.contractAddress, entrypoint: call.entrypoint, calldata: calldata(call.calldata).map(String) }; }),
      details: { walletAddress: mainnetPins.account, cairoVersion: '1', chainId: CHAIN_ID[network], version: '0x3',
        nonce: numberString(String(planned.nonce)), tip: '0',
        resourceBounds: Object.fromEntries(['l1_gas', 'l2_gas', 'l1_data_gas'].map(name => { const bound = object(bounds[name]);
          return [name, { max_amount: String(bound.max_amount), max_price_per_unit: String(bound.max_price_per_unit) }]; })),
        paymasterData: [], accountDeploymentData: [], nonceDataAvailabilityMode: 'L1', feeDataAvailabilityMode: 'L1' } },
  });
  if (input.transaction.kind !== 'invoke') throw new Error('OPERATOR_INPUT_INVALID');
  const d = input.transaction.details, rb = d.resourceBounds;
  const digest = hash.calculateInvokeTransactionHash({ ...d, senderAddress: mainnetPins.account,
    compiledCalldata: transaction.getExecuteCalldata(input.transaction.calls, '1'),
    resourceBounds: Object.fromEntries(Object.entries(rb).map(([k, v]) => [k, { max_amount: BigInt(v.max_amount), max_price_per_unit: BigInt(v.max_price_per_unit) }])) as never,
    nonceDataAvailabilityMode: stark.intDAM(d.nonceDataAvailabilityMode), feeDataAvailabilityMode: stark.intDAM(d.feeDataAvailabilityMode) });
  if (BigInt(digest) !== BigInt(planned.kmsSignsHash)) throw new Error('OPERATOR_PLAN_HASH_MISMATCH');
  if (network === 'mainnet') await preflight(input, rpc, mainnetPins, issuers);
  else await preflight(input, rpc, MAINNET_PINS, issuers, mainnetPins);
  return input;
}
/** An operator-owned regular file (no symlink); `private` also requires no group/other permissions. */
export async function readOwnedJson(path: string, options: { private: boolean; limit: number }): Promise<unknown> {
  if (!isAbsolute(path)) throw new Error('OPERATOR_PRIVATE_FILE_INVALID');
  let file;
  try {
    file = await open(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
    const info = await file.stat();
    if (!info.isFile() || (options.private && (info.mode & 0o077) !== 0) || info.uid !== process.getuid?.()
      || info.size > options.limit) throw new Error();
    const bytes = Buffer.alloc(options.limit + 1); const count = await file.read(bytes, 0, bytes.length, 0);
    if (count.bytesRead > options.limit) throw new Error();
    return JSON.parse(bytes.subarray(0, count.bytesRead).toString('utf8'));
  } catch { throw new Error('OPERATOR_PRIVATE_FILE_INVALID'); }
  finally { await file?.close(); }
}
export async function readPrivateInput(path: string): Promise<OperatorInput> {
  const raw = await readOwnedJson(path, { private: true, limit: LIMIT });
  try { return parseOperatorInput(raw); } catch (error) {
    // Keep the one status that tells the operator what to fix without revealing file contents.
    if (error instanceof Error && error.message === 'OPERATOR_NETWORK_REQUIRED') throw error;
    throw new Error('OPERATOR_PRIVATE_FILE_INVALID');
  }
}
export async function reservePrivateOutput(path: string) {
  if (!isAbsolute(path)) throw new Error('OPERATOR_OUTPUT_INVALID');
  const directory = await lstat(dirname(path));
  if (!directory.isDirectory() || directory.isSymbolicLink() || directory.uid !== process.getuid?.()
    || (directory.mode & 0o077) !== 0) throw new Error('OPERATOR_OUTPUT_INVALID');
  try {
    return await open(path, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW, 0o600);
  } catch (error) {
    // Never overwrite: an earlier run may have left a signature, or the empty file a refused or
    // failed run keeps. Say so, so the operator inspects it instead of guessing.
    if (error && typeof error === 'object' && 'code' in error && error.code === 'EEXIST') throw new Error('OPERATOR_OUTPUT_EXISTS');
    throw error;
  }
}
const SAFE_CODES = new Set([
  'OPERATOR_INPUT_INVALID', 'OPERATOR_DOMAIN_INVALID', 'OPERATOR_RPC_URL_INVALID',
  'OPERATOR_RPC_FAILED', 'OPERATOR_RPC_METHOD_FORBIDDEN', 'OPERATOR_CHAIN_MISMATCH',
  'OPERATOR_BLOCK_INVALID', 'OPERATOR_CLASS_MISMATCH', 'OPERATOR_PUBLIC_KEY_MISMATCH',
  'OPERATOR_NONCE_MISMATCH', 'OPERATOR_DEPLOYMENT_MISMATCH', 'OPERATOR_ACCOUNT_ALREADY_DEPLOYED',
  'OPERATOR_PRIVATE_FILE_INVALID', 'OPERATOR_OUTPUT_INVALID', 'OPERATOR_OUTPUT_EXISTS', 'OPERATOR_SIGNATURE_INVALID',
  'OPERATOR_ACCOUNT_MISMATCH', 'OPERATOR_USAGE', 'OPERATOR_TTY_REQUIRED',
  'OPERATOR_NETWORK_REQUIRED', 'OPERATOR_NETWORK_MISMATCH', 'OPERATOR_PLAN_INVALID', 'OPERATOR_PLAN_NOT_READY',
  'OPERATOR_PLAN_HASH_MISMATCH', 'OPERATOR_JWK_UNAVAILABLE', 'OPERATOR_JWK_MISMATCH', 'KMS_AUDIENCE_MISMATCH', 'KMS_HOLDER_MISMATCH', 'KMS_GOVERNANCE_UNPINNED',
  'KMS_NETWORK_REQUIRED', 'KMS_NETWORK_KEY_MISMATCH', 'KMS_OPERATION_FORBIDDEN',
  'KMS_CONFIG_INVALID', 'KMS_FEE_INVALID', 'KMS_FEE_LIMIT', 'KMS_TRANSACTION_DOMAIN_INVALID',
  'KMS_ACCOUNT_MISMATCH', 'KMS_DEPLOYMENT_MISMATCH', 'KMS_NOT_APPROVED',
  'KMS_PUBLIC_KEY_UNAVAILABLE', 'KMS_KEY_METADATA_INVALID', 'KMS_PUBLIC_KEY_INVALID',
  'KMS_PUBLIC_KEY_MISMATCH', 'KMS_SIGN_UNAVAILABLE', 'KMS_SIGNATURE_INVALID',
  'KMS_TOKEN_UNAVAILABLE', 'KMS_INTEGRITY_INVALID', 'KMS_HASH_INVALID',
]);
/** Cloud KMS with the operator's gcloud login (see GCP.md). */
export function operatorKms(input: OperatorInput, env: Record<string, string | undefined> = process.env): K1Provider {
  return gcpKmsProvider(input.keyId, { quotaProject: env.KAMUI_GCP_QUOTA_PROJECT || undefined, tokenMode: tokenModeFromEnv(env) });
}
export function safeStatus(error: unknown): string {
  const message = error instanceof Error ? error.message : '';
  return SAFE_CODES.has(message) ? message : 'OPERATOR_FAILED';
}
/** Fixed `--flag value` pairs in a fixed order; nothing optional, nothing defaulted. */
export function parseArgs(argv: string[]): { mode: 'check' | 'sign' | 'prepare'; network: Network; values: Record<string, string> } {
  const [mode, ...rest] = argv;
  const flags = mode === 'check' ? ['--network', '--input'] : mode === 'sign' ? ['--network', '--input', '--output']
    : mode === 'prepare' ? ['--network', '--step', '--plan', '--base', '--output'] : undefined;
  if (!flags || rest.length !== flags.length * 2 || flags.some((flag, i) => rest[i * 2] !== flag))
    throw new Error('OPERATOR_USAGE');
  const values = Object.fromEntries(flags.map((flag, i) => [flag.slice(2), rest[i * 2 + 1]]));
  let network: Network;
  try { network = parseNetwork(values.network); } catch { throw new Error('OPERATOR_NETWORK_REQUIRED'); }
  if (mode === 'prepare' && !['C1', 'C2'].includes(values.step)) throw new Error('OPERATOR_USAGE');
  return { mode: mode as 'check' | 'sign' | 'prepare', network, values };
}
/** The command-line network must match the input's: a mainnet input is never run as `--network sepolia`, or back. */
export function assertNetwork(input: OperatorInput, network: Network): void {
  if (input.network !== network) throw new Error('OPERATOR_NETWORK_MISMATCH');
}
/**
 * Mainnet confirmation names the chain, so a Sepolia habit (`SIGN <hash>`) cannot approve it, and
 * says when the signature is a fee-estimation query, which can never be submitted.
 */
export function confirmationPhrase(review: Review): string {
  // Legacy Sepolia keeps its short phrase. The pinned rehearsal profile (decoded calls) types the
  // same shape as mainnet, ESTIMATE included, so the rehearsal practises the real phrase.
  if (review.network !== 'mainnet' && !review.decoded) return `SIGN ${review.hash}`;
  const chain = review.network === 'mainnet' ? 'SN_MAIN' : 'SN_SEPOLIA';
  return isQueryVersion(review.details.version) ? `SIGN ${chain} ESTIMATE ${review.hash}` : `SIGN ${chain} ${review.hash}`;
}
/**
 * What `sign` shows before the confirmation phrase: the raw review as JSON, then on mainnet every
 * call decoded (issuer, kid, audience, modulus fingerprint, role) and the issuer comparison made.
 */
export function reviewText(review: Review): string {
  if (!review.decoded) return json(review);
  const { decoded, issuerCheck, ...raw } = review;
  return `${json(raw)}\nDecoded calls (what this signature authorizes on the registry):\n${describeMainnetCalls(decoded).join('\n')}\n`
    + `${(issuerCheck ?? []).map(line => `Issuer check: ${line}\n`).join('')}\n`;
}
const json = (value: unknown) => JSON.stringify(value, (_key, item) => typeof item === 'bigint' ? item.toString() : item, 2) + '\n';
async function main() {
  const { mode, network, values } = parseArgs(process.argv.slice(2));
  if (mode === 'prepare') {
    const base = await readOwnedJson(values.base, { private: true, limit: LIMIT });
    const plan = await readOwnedJson(values.plan, { private: false, limit: 16 * 1024 * 1024 });
    const rpcUrl = typeof (base as { rpcUrl?: unknown })?.rpcUrl === 'string' ? (base as { rpcUrl: string }).rpcUrl : '';
    // Unlike `sign`, nothing is authorized here: validate first and reserve the output only on success,
    // so a stale plan does not leave an empty file that blocks the retry.
    const step = values.step as 'C1' | 'C2', rpc = new HttpReadRpc(rpcUrl);
    const input = network === 'mainnet'
      ? await prepareMainnetInput(plan, base, step, rpc, MAINNET_PINS, new HttpIssuerKeys())
      : await prepareSepoliaRehearsalInput(plan, base, step, rpc, SEPOLIA_REHEARSAL_PINS, new HttpIssuerKeys());
    const output = await reservePrivateOutput(values.output);
    try {
      await output.writeFile(json(input)); await output.sync();
      console.log('OPERATOR_PREPARED_NOT_SIGNED');
    } finally { await output.close(); }
    return;
  }
  if (mode === 'sign' && (!process.stdin.isTTY || !process.stderr.isTTY)) throw new Error('OPERATOR_TTY_REQUIRED');
  const input = await readPrivateInput(values.input);
  assertNetwork(input, network);
  const rpc = new HttpReadRpc(input.rpcUrl);
  const issuers = new HttpIssuerKeys();
  if (mode === 'check') { await preflight(input, rpc, MAINNET_PINS, issuers); console.log('OPERATOR_PREFLIGHT_OK'); return; }
  // Reserve the destination before signing. On error keep an empty file: never silently retry/overwrite.
  const output = await reservePrivateOutput(values.output);
  try {
    const artifact = await reviewAndSign(input, { rpc, issuers, kms: operatorKms(input), confirm: async review => {
      if (review.network === 'mainnet') process.stderr.write('*** STARKNET MAINNET (SN_MAIN): this signature is valid on mainnet ***\n');
      process.stderr.write(reviewText(review));
      const phrase = confirmationPhrase(review);
      const terminal = createInterface({ input: process.stdin, output: process.stderr });
      try { return (await terminal.question(`Type ${phrase} to approve this exact signature: `)) === phrase; }
      finally { terminal.close(); }
    } });
    await output.writeFile(json(artifact));
    await output.sync(); console.log('OPERATOR_SIGNED_NOT_BROADCAST');
  } finally { await output.close(); }
}
/** What the operator does next, for the statuses a rehearsal showed are easy to misread. */
export const STATUS_HINTS: Readonly<Record<string, string>> = {
  OPERATOR_OUTPUT_EXISTS: 'The --output file already exists and is never overwritten. If it is empty (a refused or failed run), delete it and run again; if it holds a signature, review or submit that one instead.',
  KMS_NOT_APPROVED: 'Nothing was signed: the typed phrase did not match. Paste the whole phrase on one line (some terminals cut long pastes), delete the empty --output file, and run again.',
};
if (import.meta.main) main().catch(error => {
  const status = safeStatus(error);
  console.error(status);
  if (STATUS_HINTS[status]) console.error(STATUS_HINTS[status]);
  process.exitCode = 1;
});
