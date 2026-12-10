/** Operator-only signer. No secret-key input, cloud KMS mutations, RPC or broadcast path. */
import { KMSClient, GetPublicKeyCommand, SignCommand,
  type GetPublicKeyCommandOutput, type SignCommandOutput } from '@aws-sdk/client-kms';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { hexToBytes } from '@noble/curves/utils.js';
import { CallData, hash, stark, transaction,
  type SignerInterface, type Signature, type Call, type InvocationsSignerDetails,
  type DeployAccountSignerDetails, type DeclareSignerDetails, type TypedData } from 'starknet';
import { CHAIN_ID, MAINNET_PINS, SEPOLIA_REHEARSAL_PINS, assertKeyBinding, decodeMainnetCalls, parseNetwork, pinsFor,
  type DecodedCall, type MainnetPins, type Network } from './networks';
const N = secp256k1.Point.Fn.ORDER;
const MASK = (1n << 128n) - 1n;
const FIELD = (1n << 251n) + 17n * (1n << 192n) + 1n;
export interface KmsPort {
  getPublicKey(keyId: string): Promise<GetPublicKeyCommandOutput>;
  sign(keyId: string, digest: Uint8Array): Promise<SignCommandOutput>;
}
/**
 * Provider-neutral k1 backend. `publicKey` must validate the provider's key metadata and return the
 * uncompressed SEC1 point (`0x04` + x + y); `signDigest` signs the exact 32-byte digest and returns DER.
 * Implementations: `awsK1Provider` (below) and `gcpKmsProvider` (gcp-kms.ts).
 */
export interface K1Provider {
  readonly kind: 'aws' | 'gcp';
  /** Immutable key reference the provider is bound to; must equal `Config.keyId`. */
  readonly keyId: string;
  publicKey(): Promise<string>;
  signDigest(digest: Uint8Array): Promise<Uint8Array>;
}
export const AWS_KEY_ARN = /^arn:[a-z-]+:kms:[a-z0-9-]+:\d{12}:key\/[0-9a-f-]{36}$/;
export interface Review {
  kind: 'invoke' | 'deploy'; network: Network; hash: string; account: string; chainId: string;
  maxFeeFri: string; details: InvocationsSignerDetails | DeployAccountSignerDetails; calls?: Call[];
  /** Pinned invokes only (mainnet, or the Sepolia rehearsal admin): every call decoded (issuer, kid, audience, modulus fingerprint, role). */
  decoded?: DecodedCall[];
  /** Added by operator.ts: one line per `set_key` whose modulus equalled the issuer's published key. */
  issuerCheck?: string[];
}
export interface Config {
  /**
   * Required, never defaulted: `sepolia` or `mainnet`. Every signature is bound to that network's
   * chain id, and on mainnet to the pinned Cloud KMS key, account, class and registry call allowlist
   * (networks.ts). A missing or unknown value is `KMS_NETWORK_REQUIRED`.
   */
  network: Network;
  /** Immutable AWS key ARN (never an alias) or GCP key version name; stays in private local configuration. */
  keyId: string;
  /** Uncompressed SEC1 key (0x04 + x + y), independently checked against the account. */
  publicKey: string;
  accountAddress: string; classHash: string; maxFeeFri: bigint;
  /** Explicit review of each complete transaction, including query estimates. */
  approve: (review: Review) => Promise<boolean>;
}
export function awsKmsPort(region: string): KmsPort {
  if (!region) throw new Error('KMS_REGION_REQUIRED');
  const client = new KMSClient({ region, maxAttempts: 1 });
  return {
    getPublicKey: keyId => client.send(new GetPublicKeyCommand({ KeyId: keyId }),
      { abortSignal: AbortSignal.timeout(15_000) }),
    sign: (keyId, digest) => client.send(new SignCommand({ KeyId: keyId,
      Message: digest, MessageType: 'DIGEST', SigningAlgorithm: 'ECDSA_SHA_256' }),
      { abortSignal: AbortSignal.timeout(15_000) }),
  };
}
/** Never SHA256 again or add an Ethereum personal-message prefix. */
/** Wraps the AWS SDK port with the original metadata checks. Error codes are unchanged. */
export function awsK1Provider(port: KmsPort, keyId: string): K1Provider {
  if (!AWS_KEY_ARN.test(keyId)) throw new Error('KMS_CONFIG_INVALID');
  return {
    kind: 'aws', keyId,
    async publicKey() {
      let output: GetPublicKeyCommandOutput;
      try { output = await port.getPublicKey(keyId); }
      catch { throw new Error('KMS_PUBLIC_KEY_UNAVAILABLE'); }
      if (output.KeyId !== keyId || output.KeySpec !== 'ECC_SECG_P256K1'
        || output.KeyUsage !== 'SIGN_VERIFY' || !output.SigningAlgorithms?.includes('ECDSA_SHA_256')
        || !output.PublicKey) throw new Error('KMS_KEY_METADATA_INVALID');
      return spkiKey(output.PublicKey);
    },
    async signDigest(digest) {
      let result: SignCommandOutput;
      try { result = await port.sign(keyId, digest); }
      catch { throw new Error('KMS_SIGN_UNAVAILABLE'); }
      if (result.KeyId !== keyId || result.SigningAlgorithm !== 'ECDSA_SHA_256'
        || !result.Signature) throw new Error('KMS_SIGNATURE_INVALID');
      return result.Signature;
    },
  };
}
function isK1Provider(value: KmsPort | K1Provider): value is K1Provider {
  return typeof (value as K1Provider).signDigest === 'function';
}
/**
 * Recovery parity (0/1) of a low-s signature against the pinned key. The KmsK1Admin account does not
 * consume it (its ABI is [r.low, r.high, s.low, s.high]); it is computed as an extra fail-closed check.
 */
export function recoveryParity(r: bigint, s: bigint, digest: Uint8Array, publicKey: string): 0 | 1 {
  const expected = publicKey.replace(/^0x/, '').toLowerCase();
  for (const bit of [0, 1] as const) {
    try {
      const point = new secp256k1.Signature(r, s).addRecoveryBit(bit).recoverPublicKey(digest);
      if (point.toHex(false) === expected) return bit;
    } catch { /* try the other parity */ }
  }
  throw new Error('KMS_SIGNATURE_INVALID');
}
export function digestBytes(value: string): Uint8Array {
  const n = BigInt(value);
  if (n < 0n || n >= FIELD) throw new Error('KMS_HASH_INVALID');
  return Uint8Array.from(Buffer.from(n.toString(16).padStart(64, '0'), 'hex'));
}
export function signatureFelts(der: Uint8Array): string[] {
  try {
    const parsed = secp256k1.Signature.fromBytes(der, 'der');
    const r = parsed.r, s = parsed.s > N / 2n ? N - parsed.s : parsed.s; // noble 2 has no normalizeS()
    if (r <= 0n || r >= N || s <= 0n || s > N / 2n) throw new Error();
    return [r & MASK, r >> 128n, s & MASK, s >> 128n].map(n => `0x${n.toString(16)}`);
  } catch { throw new Error('KMS_SIGNATURE_INVALID'); }
}
export function spkiKey(bytes: Uint8Array): string {
  // Canonical RFC 5280 SPKI: id-ecPublicKey, namedCurve secp256k1, uncompressed SEC1.
  // Accept this exact DER structure only; no BER, arbitrary OIDs or trailing bytes.
  const prefix = Buffer.from('3056301006072a8648ce3d020106052b8104000a034200', 'hex');
  if (bytes.length !== prefix.length + 65
    || !Buffer.from(bytes.subarray(0, prefix.length)).equals(prefix)
    || bytes[prefix.length] !== 4) throw new Error('KMS_PUBLIC_KEY_INVALID');
  const point = bytes.subarray(prefix.length);
  try { secp256k1.Point.fromBytes(point).assertValidity(); }
  catch { throw new Error('KMS_PUBLIC_KEY_INVALID'); }
  return `0x${Buffer.from(point).toString('hex')}`;
}
function felt(value: string): bigint {
  const n = BigInt(value);
  if (n <= 0n || n >= FIELD) throw new Error('KMS_CONFIG_INVALID');
  return n;
}
/** KmsK1Admin constructor calldata [x.low, x.high, y.low, y.high] (decimal) for an uncompressed SEC1 key. Offline. */
export function k1ConstructorCalldata(publicKey: string): string[] {
  if (!/^0x04[0-9a-f]{128}$/i.test(publicKey)) throw new Error('KMS_CONFIG_INVALID');
  secp256k1.Point.fromHex(publicKey.slice(2)).assertValidity();
  const x = BigInt(`0x${publicKey.slice(4, 68)}`);
  const y = BigInt(`0x${publicKey.slice(68)}`);
  return [x & MASK, x >> 128n, y & MASK, y >> 128n].map(String);
}
export interface SignerOptions {
  /** Tests only: replaces the mainnet pins so a synthetic key can exercise the mainnet path. */
  mainnetPins?: MainnetPins;
  /** Tests only: replaces the Sepolia rehearsal pins (networks.ts `SEPOLIA_REHEARSAL_PINS`). */
  sepoliaPins?: MainnetPins;
}
/**
 * On mainnet this signer decodes every call and applies the allowlist and the pins of networks.ts
 * (registry, audiences, role holders). It does NOT check a `set_key` modulus against the issuer's
 * published keys: that check makes network requests and lives in operator.ts (`assertIssuerKeys`).
 * A mainnet `set_key` must therefore be signed through operator.ts, never by using this class
 * directly.
 */
export class KmsK1Signer implements SignerInterface {
  private readonly config: Config;
  private readonly provider: K1Provider;
  /** The pins this signer is bound to: mainnet's, the Sepolia rehearsal's, or none (legacy Sepolia). */
  private readonly pins: MainnetPins | undefined;
  /** An AWS `KmsPort` keeps the original behaviour; any `K1Provider` (e.g. GCP) is also accepted. */
  constructor(kms: KmsPort | K1Provider, config: Config, options: SignerOptions = {}) {
    const network = parseNetwork(config?.network);
    if (!/^0x04[0-9a-f]{128}$/i.test(config.publicKey) || config.maxFeeFri <= 0n)
      throw new Error('KMS_CONFIG_INVALID');
    this.provider = isK1Provider(kms) ? kms : awsK1Provider(kms, config.keyId);
    if (this.provider.keyId !== config.keyId) throw new Error('KMS_CONFIG_INVALID');
    secp256k1.Point.fromHex(config.publicKey.slice(2)).assertValidity();
    felt(config.accountAddress); felt(config.classHash);
    const mainnetPins = options.mainnetPins ?? MAINNET_PINS, sepoliaPins = options.sepoliaPins ?? SEPOLIA_REHEARSAL_PINS;
    assertKeyBinding(network, { kind: this.provider.kind, keyId: config.keyId, publicKey: config.publicKey,
      accountAddress: config.accountAddress, classHash: config.classHash }, mainnetPins, sepoliaPins);
    this.pins = pinsFor(network, config.accountAddress, mainnetPins, sepoliaPins);
    if (this.pins && config.maxFeeFri > this.pins.maxFeeFri) throw new Error('KMS_CONFIG_INVALID');
    this.config = { ...config, network, publicKey: config.publicKey.toLowerCase() };
  }
  get network(): Network { return this.config.network; }
  async getPubKey(): Promise<string> {
    // Providers may return the same SEC1 point in either hex case; compare canonically.
    const point = await this.provider.publicKey();
    if (typeof point !== 'string' || point.toLowerCase() !== this.config.publicKey)
      throw new Error('KMS_PUBLIC_KEY_MISMATCH');
    return `0x${this.config.publicKey.slice(4)}`;
  }
  constructorCalldata(): string[] { return k1ConstructorCalldata(this.config.publicKey); }
  private check(details: InvocationsSignerDetails | DeployAccountSignerDetails): bigint {
    let chain: bigint;
    try { chain = BigInt(details.chainId); } catch { throw new Error('KMS_TRANSACTION_DOMAIN_INVALID'); }
    if (chain !== BigInt(CHAIN_ID[this.config.network])
      || ![3n, (1n << 128n) + 3n].includes(BigInt(details.version)))
      throw new Error('KMS_TRANSACTION_DOMAIN_INVALID');
    const integer = (value: unknown, bits: bigint) => {
      if (typeof value !== 'bigint' && typeof value !== 'string' && typeof value !== 'number')
        throw new Error('KMS_FEE_INVALID');
      if (typeof value === 'number' && !Number.isSafeInteger(value)) throw new Error('KMS_FEE_INVALID');
      const n = BigInt(value);
      if (n < 0n || n >= 1n << bits) throw new Error('KMS_FEE_INVALID');
      return n;
    };
    const tip = integer(details.tip, 64n);
    let maximum = 0n;
    for (const name of ['l1_gas', 'l2_gas', 'l1_data_gas'] as const) {
      const resource = details.resourceBounds[name];
      if (!resource) throw new Error('KMS_FEE_INVALID');
      const amount = integer(resource.max_amount, 64n);
      maximum += amount * integer(resource.max_price_per_unit, 128n);
      if (name === 'l2_gas') maximum += amount * tip;
    }
    if (maximum > this.config.maxFeeFri) throw new Error('KMS_FEE_LIMIT');
    return maximum;
  }
  private async sign(review: Review): Promise<string[]> {
    if (await this.config.approve(structuredClone(review)) !== true) throw new Error('KMS_NOT_APPROVED');
    await this.getPubKey();
    const digest = digestBytes(review.hash);
    const felts = signatureFelts(await this.provider.signDigest(digest));
    const r = BigInt(felts[0]) + (BigInt(felts[1]) << 128n);
    const s = BigInt(felts[2]) + (BigInt(felts[3]) << 128n);
    if (!secp256k1.verify(new secp256k1.Signature(r, s).toBytes('compact'), digest, hexToBytes(this.config.publicKey.slice(2)), { prehash: false }))
      throw new Error('KMS_SIGNATURE_INVALID');
    recoveryParity(r, s, digest, this.config.publicKey);
    return felts;
  }
  async signTransaction(calls: Call[], input: InvocationsSignerDetails): Promise<Signature> {
    const details = structuredClone(input), snapshot = structuredClone(calls);
    const maximum = this.check(details);
    if (BigInt(details.walletAddress) !== BigInt(this.config.accountAddress) || details.cairoVersion !== '1')
      throw new Error('KMS_ACCOUNT_MISMATCH');
    const decoded = this.pins ? decodeMainnetCalls(snapshot, this.pins) : undefined;
    const txHash = hash.calculateInvokeTransactionHash({ ...details,
      senderAddress: details.walletAddress,
      compiledCalldata: transaction.getExecuteCalldata(snapshot, '1'),
      nonceDataAvailabilityMode: stark.intDAM(details.nonceDataAvailabilityMode),
      feeDataAvailabilityMode: stark.intDAM(details.feeDataAvailabilityMode) });
    return this.sign({ kind: 'invoke', network: this.config.network, hash: txHash, account: this.config.accountAddress,
      chainId: String(details.chainId), maxFeeFri: String(maximum), details, calls: snapshot,
      ...(decoded ? { decoded } : {}) });
  }
  async signDeployAccountTransaction(input: DeployAccountSignerDetails): Promise<Signature> {
    const details = structuredClone(input);
    const maximum = this.check(details);
    const calldata = CallData.compile(details.constructorCalldata);
    const address = hash.calculateContractAddressFromHash(details.addressSalt, details.classHash, calldata, 0);
    if (BigInt(details.contractAddress) !== BigInt(address)
      || BigInt(details.classHash) !== BigInt(this.config.classHash)
      || BigInt(address) !== BigInt(this.config.accountAddress)
      || calldata.length !== 4 || calldata.some((v, i) => BigInt(v) !== BigInt(this.constructorCalldata()[i])))
      throw new Error('KMS_DEPLOYMENT_MISMATCH');
    const txHash = hash.calculateDeployAccountTransactionHash({ ...details,
      salt: details.addressSalt, compiledConstructorCalldata: calldata,
      nonceDataAvailabilityMode: stark.intDAM(details.nonceDataAvailabilityMode),
      feeDataAvailabilityMode: stark.intDAM(details.feeDataAvailabilityMode) });
    return this.sign({ kind: 'deploy', network: this.config.network, hash: txHash, account: address,
      chainId: String(details.chainId), maxFeeFri: String(maximum), details });
  }
  async signMessage(_data: TypedData, _address: string): Promise<Signature> {
    throw new Error('KMS_MESSAGE_SIGNING_DISABLED');
  }
  async signDeclareTransaction(_details: DeclareSignerDetails): Promise<Signature> {
    throw new Error('KMS_DECLARE_SIGNING_DISABLED');
  }
}
