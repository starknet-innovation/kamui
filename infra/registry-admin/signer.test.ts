import { describe, expect, test } from 'bun:test';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { hexToBytes } from '@noble/curves/utils.js';
import { constants, hash, stark, transaction, type InvocationsSignerDetails, type DeployAccountSignerDetails } from 'starknet';
import { KmsK1Signer, digestBytes, signatureFelts, type Config, type K1Provider, type Review } from './signer';
function fixture(approve: Config['approve'] = async () => true) {
  // Ephemeral synthetic key lives only in this test; never serialized or printed.
  const key = secp256k1.utils.randomSecretKey();
  const publicKey = `0x${Buffer.from(secp256k1.getPublicKey(key, false)).toString('hex')}`;
  const keyId = 'projects/kamui-test-project/locations/europe-west1/keyRings/kamui-registry-admin-sepolia'
    + '/cryptoKeys/registry-admin/cryptoKeyVersions/1';
  const requests: Uint8Array[] = [];
  const port: K1Provider = {
    kind: 'gcp', keyId,
    async publicKey() { return publicKey; },
    async signDigest(digest) {
      requests.push(digest);
      const low = secp256k1.Signature.fromBytes(secp256k1.sign(digest, key, { prehash: false }));
      // KMS can return high-s. The adapter must normalize before Cairo verification.
      const high = new secp256k1.Signature(low.r, secp256k1.Point.Fn.ORDER - low.s);
      return high.toBytes('der');
    },
  };
  const config: Config = { network: 'sepolia', keyId, publicKey, accountAddress: '0x123', classHash: '0x456', maxFeeFri: 1000n, approve };
  const signer = new KmsK1Signer(port, config);
  const details: InvocationsSignerDetails = {
    walletAddress: config.accountAddress, chainId: constants.StarknetChainId.SN_SEPOLIA,
    cairoVersion: '1', version: '0x3', nonce: 1, tip: 0,
    resourceBounds: { l1_gas: { max_amount: 2n, max_price_per_unit: 3n },
      l2_gas: { max_amount: 4n, max_price_per_unit: 5n }, l1_data_gas: { max_amount: 6n, max_price_per_unit: 7n } },
    paymasterData: [], accountDeploymentData: [], nonceDataAvailabilityMode: 'L1', feeDataAvailabilityMode: 'L1',
  };
  const calls = [{ contractAddress: '0xabc', entrypoint: 'set_key', calldata: ['1', '2'] }];
  return { signer, config, port, requests, details, calls };
}
function fromFelts(data: string[]) {
  return new secp256k1.Signature(BigInt(data[0]) + (BigInt(data[1]) << 128n), BigInt(data[2]) + (BigInt(data[3]) << 128n));
}
describe('operator KMS k1 signer', () => {
  test('signs exact v3 digest and returns canonical four-limb Cairo signature', async () => {
    let reviewed: Review | undefined;
    const f = fixture(async value => { reviewed = value; return true; });
    expect(await f.signer.getPubKey()).toBe(`0x${f.config.publicKey.slice(4)}`);
    const result = await f.signer.signTransaction(f.calls, f.details) as string[];
    const expectedHash = hash.calculateInvokeTransactionHash({ ...f.details,
      senderAddress: f.details.walletAddress, compiledCalldata: transaction.getExecuteCalldata(f.calls, '1'),
      nonceDataAvailabilityMode: stark.intDAM(f.details.nonceDataAvailabilityMode),
      feeDataAvailabilityMode: stark.intDAM(f.details.feeDataAvailabilityMode) });
    expect(f.requests).toEqual([digestBytes(expectedHash)]);
    expect(reviewed?.hash).toBe(expectedHash);
    expect(reviewed?.maxFeeFri).toBe('68');
    expect(result).toHaveLength(4);
    const signature = fromFelts(result);
    expect(signature.s <= secp256k1.Point.Fn.ORDER / 2n).toBe(true);
    expect(secp256k1.verify(signature.toBytes('compact'), f.requests[0], hexToBytes(f.config.publicKey.slice(2)), { prehash: false })).toBe(true);
  });
  test('review rejection does not contact KMS', async () => {
    const f = fixture(async () => false);
    f.port.publicKey = async () => { throw new Error('must not contact'); };
    await expect(f.signer.signTransaction(f.calls, f.details)).rejects.toThrow('KMS_NOT_APPROVED');
    expect(f.requests).toHaveLength(0);
  });
  test('snapshots details and calls before async review', async () => {
    let review: Review | undefined;
    const f = fixture(async value => {
      review = value; f.calls[0].calldata[0] = '999'; f.details.nonce = 999;
      value.hash = '0x1'; return true;
    });
    await f.signer.signTransaction(f.calls, f.details);
    expect(f.requests[0]).not.toEqual(digestBytes('0x1'));
    expect(review?.details.nonce).toBe(1);
  });
  for (const change of ['chain', 'version', 'account', 'cairo', 'fee', 'tip', 'missing-bound'] as const) {
    test(`refuses ${change} before KMS`, async () => {
      const f = fixture();
      if (change === 'chain') f.details.chainId = constants.StarknetChainId.SN_MAIN;
      if (change === 'version') (f.details as any).version = '0x0';
      if (change === 'account') f.details.walletAddress = '0x124';
      if (change === 'cairo') f.details.cairoVersion = '0';
      if (change === 'fee') f.details.resourceBounds.l1_data_gas.max_amount = 1000n;
      if (change === 'tip') f.details.tip = 1000;
      if (change === 'missing-bound') delete (f.details.resourceBounds as any).l1_data_gas;
      await expect(f.signer.signTransaction(f.calls, f.details)).rejects.toThrow();
      expect(f.requests).toHaveLength(0);
    });
  }
  test('rejects a mismatched public key', async () => {
    const f = fixture(); const other = fixture();
    f.port.publicKey = other.port.publicKey;
    await expect(f.signer.getPubKey()).rejects.toThrow('KMS_PUBLIC_KEY_MISMATCH');
  });
  test('malformed and unrelated signatures fail closed', async () => {
    const f = fixture();
    f.port.signDigest = async () => new Uint8Array([1]);
    await expect(f.signer.signTransaction(f.calls, f.details)).rejects.toThrow('KMS_SIGNATURE_INVALID');
    const other = fixture(); f.port.signDigest = other.port.signDigest;
    await expect(f.signer.signTransaction(f.calls, f.details)).rejects.toThrow('KMS_SIGNATURE_INVALID');
  });
  test('deployment is bound to key, salt, class and predicted address', async () => {
    const f = fixture(); const calldata = f.signer.constructorCalldata();
    const address = hash.calculateContractAddressFromHash(9, f.config.classHash, calldata, 0);
    const signer = new KmsK1Signer(f.port, { ...f.config, accountAddress: address });
    const { walletAddress, cairoVersion, ...common } = f.details;
    const details: DeployAccountSignerDetails = { ...common, classHash: f.config.classHash,
      addressSalt: 9, contractAddress: address, constructorCalldata: calldata };
    expect(await signer.signDeployAccountTransaction(details)).toHaveLength(4);
    await expect(signer.signDeployAccountTransaction({ ...details, contractAddress: '0x1' })).rejects.toThrow('KMS_DEPLOYMENT_MISMATCH');
    await expect(signer.signDeployAccountTransaction({ ...details, classHash: '0x457' })).rejects.toThrow('KMS_DEPLOYMENT_MISMATCH');
    await expect(signer.signDeployAccountTransaction({ ...details, addressSalt: 10 })).rejects.toThrow('KMS_DEPLOYMENT_MISMATCH');
    await expect(signer.signDeployAccountTransaction({ ...details, constructorCalldata: ['1', '0', '1', '0'] })).rejects.toThrow('KMS_DEPLOYMENT_MISMATCH');
  });
  test('query hash differs and generic message/declaration signing disabled', async () => {
    const f = fixture(); await f.signer.signTransaction(f.calls, f.details);
    await f.signer.signTransaction(f.calls, { ...f.details, version: '0x100000000000000000000000000000003' });
    expect(f.requests[0]).not.toEqual(f.requests[1]);
    await expect(f.signer.signMessage({} as any, '0x123')).rejects.toThrow('KMS_MESSAGE_SIGNING_DISABLED');
    await expect(f.signer.signDeclareTransaction({} as any)).rejects.toThrow('KMS_DECLARE_SIGNING_DISABLED');
  });
  test('DER is strict; digest is 32 bytes, big endian and field bounded', () => {
    expect(Buffer.from(digestBytes('0x123')).toString('hex')).toBe('0'.repeat(61) + '123');
    expect(() => digestBytes('-1')).toThrow(); expect(() => digestBytes(`0x1${'0'.repeat(64)}`)).toThrow();
    expect(() => signatureFelts(new Uint8Array([0x30, 0]))).toThrow('KMS_SIGNATURE_INVALID');
  });
});

test('public DER vector matches the shared Cairo signature', async () => {
  const vector = await Bun.file(new URL('./public-vector.json', import.meta.url)).json();
  expect(signatureFelts(Buffer.from(vector.der, 'hex'))).toEqual(vector.felts);
  expect(secp256k1.verify(fromFelts(vector.felts).toBytes('compact'), digestBytes(vector.digest), hexToBytes(vector.publicKey.slice(2)), { prehash: false })).toBe(true);
});
