// Kamui: a starknet.js signer for an OpenZeppelin Eth-signer account (EthAccountUpgradeable) whose
// secp256k1 key lives in a Cloud KMS HSM and never leaves it.
//
// The account validates `[r.low, r.high, s.low, s.high]`, a secp256k1 ECDSA signature over the
// transaction hash read as a u256 (openzeppelin_account::utils::signature::is_valid_eth_signature).
// Hashes are computed exactly as starknet.js's own Signer/EthSigner compute them (including SNIP-36
// proof facts and query versions used by fee estimation), then:
//   hash -> 32 bytes -> KMS asymmetricSign (digest.sha256) -> CRC32C checks -> DER decode
//   -> low-s normalization -> local verification against the pinned public key -> 4 felts.
//
// The public key is pinned at construction (after the startup checks in relayer-signer.ts); a
// signature that does not verify under it is refused, so a swapped KMS key cannot sign silently.
// Only INVOKE transactions are signed by default. DEPLOY_ACCOUNT is enabled only for the operator
// script, and only for this key's own account. Typed messages and DECLARE are refused.
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { hexToBytes } from '@noble/curves/utils.js';
import {
  CallData, hash, stark, transaction,
  type Call, type DeclareSignerDetails, type DeployAccountSignerDetails, type InvocationsSignerDetails,
  type Signature, type SignerInterface, type TypedData,
} from 'starknet';
import type { Secp256k1Kms } from './gcp-kms';

const N = secp256k1.Point.Fn.ORDER;
const HALF_N = N >> 1n;
const MASK_128 = (1n << 128n) - 1n;
const FIELD = (1n << 251n) + 17n * (1n << 192n) + 1n;
/** INVOKE/DEPLOY_ACCOUNT V3 and its query (fee estimation) variant. */
const V3_VERSIONS = [3n, (1n << 128n) + 3n];

const hex = (n: bigint) => `0x${n.toString(16)}`;

/** Validates an uncompressed SEC1 secp256k1 point (`0x04` + x + y) and returns it lowercase. */
export function assertSec1Point(publicKey: string): string {
  if (!/^0x04[0-9a-fA-F]{128}$/.test(publicKey)) throw new Error('KMS_PUBLIC_KEY_INVALID');
  try { secp256k1.Point.fromHex(publicKey.slice(2)).assertValidity(); }
  catch { throw new Error('KMS_PUBLIC_KEY_INVALID'); }
  return publicKey.toLowerCase();
}

/** OZ EthAccount constructor calldata / `get_public_key` result: Secp256k1Point as (x: u256, y: u256). */
export function ozEthPublicKeyCalldata(publicKey: string): string[] {
  const point = assertSec1Point(publicKey);
  const x = BigInt(`0x${point.slice(4, 68)}`), y = BigInt(`0x${point.slice(68)}`);
  return [x & MASK_128, x >> 128n, y & MASK_128, y >> 128n].map(hex);
}

/** The inverse of `ozEthPublicKeyCalldata`: four felts from `get_public_key` to a SEC1 point. */
export function sec1FromOzEthPublicKey(felts: readonly string[]): string {
  if (!Array.isArray(felts) || felts.length !== 4) throw new Error('RELAYER_ACCOUNT_KEY_MALFORMED');
  const limbs = felts.map((felt) => {
    if (typeof felt !== 'string' || !/^0x[0-9a-fA-F]{1,64}$/.test(felt)) throw new Error('RELAYER_ACCOUNT_KEY_MALFORMED');
    const n = BigInt(felt);
    if (n > MASK_128) throw new Error('RELAYER_ACCOUNT_KEY_MALFORMED');
    return n;
  });
  const x = limbs[0]! + (limbs[1]! << 128n), y = limbs[2]! + (limbs[3]! << 128n);
  try { return assertSec1Point(`0x04${x.toString(16).padStart(64, '0')}${y.toString(16).padStart(64, '0')}`); }
  catch { throw new Error('RELAYER_ACCOUNT_KEY_MALFORMED'); }
}

/** A Starknet hash (a felt) as the 32-byte big-endian digest KMS signs. */
export function digestBytes(value: string | bigint): Uint8Array {
  const n = BigInt(value);
  if (n < 0n || n >= FIELD) throw new Error('KMS_HASH_INVALID');
  return Uint8Array.from(Buffer.from(n.toString(16).padStart(64, '0'), 'hex'));
}

/**
 * DER -> low-s (r, s) -> verified against the pinned key -> `[r.low, r.high, s.low, s.high]`.
 * The OZ account does not itself reject high-s; normalizing keeps one canonical signature per hash.
 */
export function ozEthSignature(der: Uint8Array, digest: Uint8Array, publicKey: string): string[] {
  let r: bigint, s: bigint;
  try {
    const parsed = secp256k1.Signature.fromBytes(der, 'der');
    r = parsed.r; s = parsed.s > HALF_N ? N - parsed.s : parsed.s; // noble 2 has no normalizeS()
  } catch { throw new Error('KMS_SIGNATURE_INVALID'); }
  if (r <= 0n || r >= N || s <= 0n || s > HALF_N) throw new Error('KMS_SIGNATURE_INVALID');
  let valid = false;
  // noble 2: verify takes compact signature bytes and key bytes, and hashes the message unless prehash is false.
  try { valid = secp256k1.verify(new secp256k1.Signature(r, s).toBytes('compact'), digest, hexToBytes(publicKey.slice(2)), { lowS: true, prehash: false }); }
  catch { valid = false; }
  if (!valid) throw new Error('KMS_SIGNATURE_MISMATCH');
  return [r & MASK_128, r >> 128n, s & MASK_128, s >> 128n].map(hex);
}

export interface GcpKmsEthSignerConfig {
  /** Uncompressed SEC1 key checked at startup against KMS and against the account on chain. */
  publicKey: string;
  /** The OZ EthAccount this signer signs for; INVOKE from any other sender is refused. */
  accountAddress: string;
  /** Hex chain id (e.g. SN_SEPOLIA encoded); transactions for any other chain are refused. */
  chainId: string;
  /** Operator script only: allow DEPLOY_ACCOUNT of this key's own account with this class hash. */
  deployAccount?: { classHash: string };
}

export class GcpKmsEthSigner implements SignerInterface {
  private readonly publicKey: string;
  private readonly account: bigint;
  private readonly chainId: bigint;

  constructor(private readonly kms: Pick<Secp256k1Kms, 'signDigest'>, private readonly config: GcpKmsEthSignerConfig) {
    this.publicKey = assertSec1Point(config.publicKey);
    const felt = (value: string) => {
      if (typeof value !== 'string' || !/^0x[0-9a-fA-F]{1,64}$/.test(value)) throw new Error('KMS_CONFIG_INVALID');
      const n = BigInt(value);
      if (n === 0n || n >= FIELD) throw new Error('KMS_CONFIG_INVALID');
      return n;
    };
    this.account = felt(config.accountAddress);
    this.chainId = felt(config.chainId);
    if (config.deployAccount) felt(config.deployAccount.classHash);
  }

  /** Like starknet.js EthSigner: x and y without the SEC1 prefix. Does not call KMS. */
  async getPubKey(): Promise<string> {
    return `0x${this.publicKey.slice(4)}`;
  }

  private domain(details: { chainId: unknown; version: unknown }): void {
    let chain: bigint, version: bigint;
    try { chain = BigInt(details.chainId as string); version = BigInt(details.version as string); }
    catch { throw new Error('KMS_TRANSACTION_DOMAIN_INVALID'); }
    if (chain !== this.chainId || !V3_VERSIONS.includes(version)) throw new Error('KMS_TRANSACTION_DOMAIN_INVALID');
  }

  /** Signs one 32-byte hash through KMS and returns the verified 4-felt OZ Eth signature. */
  async signHash(msgHash: string | bigint): Promise<string[]> {
    const digest = digestBytes(msgHash);
    return ozEthSignature(await this.kms.signDigest(digest), digest, this.publicKey);
  }

  async signTransaction(transactions: Call[], details: InvocationsSignerDetails): Promise<Signature> {
    this.domain(details);
    if (BigInt(details.walletAddress) !== this.account) throw new Error('KMS_ACCOUNT_MISMATCH');
    if (details.cairoVersion !== '1') throw new Error('KMS_ACCOUNT_MISMATCH');
    // Same computation as starknet.js Signer.signTransaction (proof facts included via the spread).
    const msgHash = hash.calculateInvokeTransactionHash({
      ...details,
      senderAddress: details.walletAddress,
      compiledCalldata: transaction.getExecuteCalldata(transactions, details.cairoVersion),
      version: details.version,
      nonceDataAvailabilityMode: stark.intDAM(details.nonceDataAvailabilityMode),
      feeDataAvailabilityMode: stark.intDAM(details.feeDataAvailabilityMode),
    });
    return this.signHash(msgHash);
  }

  async signDeployAccountTransaction(details: DeployAccountSignerDetails): Promise<Signature> {
    const deploy = this.config.deployAccount;
    if (!deploy) throw new Error('KMS_DEPLOY_ACCOUNT_DISABLED');
    this.domain(details);
    const compiledConstructorCalldata = CallData.compile(details.constructorCalldata);
    const expected = ozEthPublicKeyCalldata(this.publicKey);
    const address = hash.calculateContractAddressFromHash(details.addressSalt, details.classHash, compiledConstructorCalldata, 0);
    if (BigInt(details.classHash) !== BigInt(deploy.classHash)
      || BigInt(details.contractAddress) !== BigInt(address) || BigInt(address) !== this.account
      || compiledConstructorCalldata.length !== 4 || compiledConstructorCalldata.some((v, i) => BigInt(v) !== BigInt(expected[i]!)))
      throw new Error('KMS_DEPLOYMENT_MISMATCH');
    const msgHash = hash.calculateDeployAccountTransactionHash({
      ...details,
      salt: details.addressSalt,
      compiledConstructorCalldata,
      version: details.version,
      nonceDataAvailabilityMode: stark.intDAM(details.nonceDataAvailabilityMode),
      feeDataAvailabilityMode: stark.intDAM(details.feeDataAvailabilityMode),
    });
    return this.signHash(msgHash);
  }

  /** The relayer never signs off-chain messages; it is the caller of outside executions, not a signer. */
  async signMessage(_typedData: TypedData, _accountAddress: string): Promise<Signature> {
    throw new Error('KMS_MESSAGE_SIGNING_DISABLED');
  }

  async signDeclareTransaction(_details: DeclareSignerDetails): Promise<Signature> {
    throw new Error('KMS_DECLARE_SIGNING_DISABLED');
  }
}
