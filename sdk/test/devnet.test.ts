// End to end against a local devnet, with the production owner, session and spending code
// (`DevAccount`) and the real `KamuiAccount` class for the address derivation.
//
//   docker run --rm -p 127.0.0.1:5050:5050 shardlabs/starknet-devnet-rs:latest --seed 0
//   (cd ../contracts && scarb build && scarb build --test)
//   bun test test/devnet.test.ts
//
// Skipped when no devnet answers on DEVNET_URL (default http://127.0.0.1:5050).
import { beforeAll, describe, expect, test } from 'bun:test';
import { Account, RpcProvider, ec, json, num, typedData as snip12, type Call, type TypedData } from 'starknet';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { keccak_256 } from '@noble/hashes/sha3.js';
import {
  KamuiReader,
  OWNER_KINDS,
  OWNER_VALIDATE_GAS,
  SESSION_KEY_INTERFACE_ID,
  SRC6_ID,
  SRC9_V2_ID,
  accountAddress,
  addOwnerCall,
  addOwnerKeepSessionsCall,
  addOwnerOfKindCall,
  createOwnerAccount,
  ownerKey,
  ownerOutsideExecutionWith,
  ownerSignTypedDataWith,
  passkeyOwnerSigner,
  removeOwnerOfKindCall,
  signNewOwnerWith,
  walletOwnerSigner,
  evmOwnerSigner,
  evmPubkeyFelts,
  proposedOps,
  eip191Digest,
  GUARDIAN_ADD_TIMELOCK_SECONDS,
  GUARDIAN_RECOVERY_DELAY_SECONDS,
  cancelGuardianRecoveryCall,
  executeAddGuardianCall,
  finalizeGuardianRecoveryCall,
  guardianOpId,
  initiateGuardianRecoveryCall,
  proposeAddGuardianCall,
  signGuardianApprovalWith,
  createSessionAccount,
  createSessionCalls,
  deployAccountCall,
  newKeyPair,
  nextSessionNonce,
  ownerOutsideExecution,
  ownerSignTypedData,
  removeOwnerCall,
  revokeSessionCall,
  sessionCall,
  sessionOutsideExecution,
  sessionSignature,
  sessionSignTypedData,
  signNewOwner,
  type Connection,
  typedDataHash,
  verifyMessageSignature,
  verifySessionMessageSignature,
  type KeyPair,
  type SessionParams,
} from '../src';
import { ORIGIN, RP_ID, SoftwarePasskeys } from './passkey-helpers';

const RPC = process.env.DEVNET_URL ?? 'http://127.0.0.1:5050';
const ARTIFACTS = `${import.meta.dir}/../../contracts/target/dev`;
const STRK = 10n ** 18n;
const TIMEOUT = 180_000;

async function rpc<T>(method: string, params: unknown): Promise<T> {
  const res = await fetch(RPC, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const body = (await res.json()) as { result?: T; error?: { message: string } };
  if (body.result === undefined) throw new Error(`${method}: ${body.error?.message}`);
  return body.result;
}

const devnetUp = await rpc('starknet_chainId', []).then(() => true, () => false);
if (!devnetUp) console.log(`no devnet at ${RPC}: skipping the devnet tests`);

describe.skipIf(!devnetUp)('devnet', () => {
  const provider = new RpcProvider({ nodeUrl: RPC });
  let chainId: string;
  let relayer: Account;
  let account: string; // a DevAccount
  let reader: KamuiReader;
  let target: string;
  const owner: KeyPair = newKeyPair();
  const session = { ...newKeyPair(), validUntil: Math.floor(Date.now() / 1000) + 3600 };

  // `scarb build` leaves out the contracts of contracts/tests: `scarb build --test` writes those,
  // without their compiled class, which snforge's compiler makes here.
  const artifact = async (name: string) => {
    const built = `${ARTIFACTS}/kamui_${name}`;
    const forTests = `${ARTIFACTS}/kamui_tests_${name}.test.contract_class.json`;
    if (await Bun.file(`${built}.contract_class.json`).exists()) {
      return {
        contract: json.parse(await Bun.file(`${built}.contract_class.json`).text()),
        casm: json.parse(await Bun.file(`${built}.compiled_contract_class.json`).text()),
      };
    }
    const compiler = Bun.spawnSync(['universal-sierra-compiler', 'compile-contract', '--sierra-path', forTests]);
    if (!compiler.success) throw new Error(`universal-sierra-compiler: ${compiler.stderr.toString()}`);
    return { contract: json.parse(await Bun.file(forTests).text()), casm: json.parse(compiler.stdout.toString()) };
  };
  const declare = async (name: string) => {
    const { class_hash, transaction_hash } = await relayer.declareIfNot(await artifact(name));
    if (transaction_hash) await provider.waitForTransaction(transaction_hash);
    return class_hash;
  };
  const deploy = async (classHash: string, constructorCalldata: string[]) => {
    const { contract_address, transaction_hash } = await relayer.deployContract({
      classHash,
      constructorCalldata,
      salt: num.toHex(BigInt(Date.now())),
    });
    await provider.waitForTransaction(transaction_hash);
    return contract_address;
  };
  /** Sends a call from the relayer and waits; throws if it reverts. */
  const relay = async (call: Call) => {
    const { transaction_hash } = await relayer.execute(call);
    const receipt = (await provider.waitForTransaction(transaction_hash)) as any;
    if (receipt.execution_status !== 'SUCCEEDED') throw new Error(receipt.revert_reason);
  };
  /** The reason a relayed call would fail, or null if it would go through. */
  const refusal = async (call: Call): Promise<string | null> =>
    relayer.estimateInvokeFee(call).then(() => null, (e: Error) => e.message);
  const asOwner = (calls: Call[], key = owner) =>
    relay(ownerOutsideExecution({ chainId, account, calls, ownerPrivateKey: key.privateKey, window: { executeBefore: session.validUntil } }));
  const count = async () => Number(BigInt((await provider.callContract({ contractAddress: target, entrypoint: 'count', calldata: [] }))[0]!));
  const count2 = count;
  const ping = (): Call => ({ contractAddress: target, entrypoint: 'ping', calldata: [] });
  const spend = (amount: number): Call => ({ contractAddress: target, entrypoint: 'transfer', calldata: ['0x1', num.toHex(amount), '0x0'] });
  const sessionParams = (): SessionParams => ({
    sessionPublicKey: session.publicKey,
    validUntil: session.validUntil,
    maxCalls: 6,
    maxFeePerTx: 10n * STRK,
    scope: { kind: 'contracts', calls: [{ to: target, entrypoint: 'ping' }, { to: target, entrypoint: 'transfer' }] },
  });
  const limit = () => ({ token: target, maxPerCall: 100n, maxPerWindow: 150n, windowSeconds: 3600 });
  /** A sign-in message (SNIP-12 revision 1) for this devnet. */
  const signIn = (nonce = '0x1234'): TypedData => ({
    types: {
      StarknetDomain: [
        { name: 'name', type: 'shortstring' },
        { name: 'version', type: 'shortstring' },
        { name: 'chainId', type: 'shortstring' },
        { name: 'revision', type: 'shortstring' },
      ],
      SignIn: [
        { name: 'statement', type: 'string' },
        { name: 'nonce', type: 'felt' },
      ],
    },
    primaryType: 'SignIn',
    domain: { name: 'Example Game', version: '1', chainId, revision: '1' },
    message: { statement: 'Sign in to Example Game', nonce },
  });
  /** The session's connection, as `finishConnect` returns it. */
  const connection = () => ({ account, chainId, classHash: '0x0', session: { ...session, maxCalls: 6 } });
  const sponsored = async (calls: Call[], fromOffset = 0) => {
    const next = await nextSessionNonce(reader, session.publicKey, 6, fromOffset);
    if (!next) throw new Error('session exhausted');
    return sessionOutsideExecution({ chainId, account, calls, session, nonce: next.nonce });
  };

  beforeAll(async () => {
    chainId = await provider.getChainId();
    const [first] = await rpc<{ address: string; private_key: string }[]>('devnet_getPredeployedAccounts', {});
    relayer = new Account({ provider, address: first!.address, signer: first!.private_key });
    // The verifier classes the account library-calls for owners that are not a device key.
    for (const verifier of ['WebAuthnP256Verifier', 'StarkSnip12Verifier', 'EIP191Secp256k1Verifier']) await declare(verifier);
    account = await deploy(await declare('DevAccount'), [owner.publicKey]);
    target = await deploy(await declare('Target'), []);
    await rpc('devnet_mint', { address: account, amount: Number(100n * STRK), unit: 'FRI' });
    reader = new KamuiReader(provider, account);
  }, TIMEOUT);

  test('the computed address is where the KamuiAccount class deploys', async () => {
    const classHash = await declare('KamuiAccount');
    const identity = num.toHex(BigInt(Date.now()));
    await relay(deployAccountCall(classHash, 'some-aud.apps.example', identity));
    const address = accountAddress(classHash, 'some-aud.apps.example', identity);
    const deployed = new KamuiReader(provider, address);
    expect(await deployed.isDeployed()).toBe(true);
    expect(BigInt(await deployed.identity())).toBe(BigInt(identity));
    expect(await deployed.owners()).toEqual([]);
    expect(BigInt(await deployed.ownersAnchor())).toBe(0n);
  }, TIMEOUT);

  // The move between account classes (docs/guide/account-classes.md), on-chain part: the account
  // the device key owns (this DevAccount, standing in for the legacy class, since a KamuiAccount
  // has no owner here without a login proof) sends the keychain's move, one `transfer` of its
  // whole balance per token, to the user's address under the current class, deployed and
  // ownerless as /deploy/authenticated leaves it. The backend's checks on that request are unit
  // tested in services/backend (wallet-sponsor.test.ts).
  test('an owner moves the account\'s STRK to the same user\'s address under the current class', async () => {
    const STRK_TOKEN = '0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d';
    const balance = async (holder: string) => {
      const [low, high] = await provider.callContract({ contractAddress: STRK_TOKEN, entrypoint: 'balance_of', calldata: [holder] });
      return (BigInt(high!) << 128n) | BigInt(low!);
    };
    const classHash = await declare('KamuiAccount');
    const identity = num.toHex(BigInt(Date.now()) + 1n);
    await relay(deployAccountCall(classHash, 'some-aud.apps.example', identity));
    const newAccount = accountAddress(classHash, 'some-aud.apps.example', identity);
    const held = await balance(account);
    expect(held).toBeGreaterThan(0n);
    const newBefore = await balance(newAccount);
    const move: Call = { contractAddress: STRK_TOKEN, entrypoint: 'transfer', calldata: [newAccount, num.toHex(held & ((1n << 128n) - 1n)), num.toHex(held >> 128n)] };
    await asOwner([move]);
    expect(await balance(account)).toBe(0n);
    expect(await balance(newAccount)).toBe(newBefore + held);
    // Put it back: the tests after this one spend from the account.
    await rpc('devnet_mint', { address: account, amount: Number(held), unit: 'FRI' });
  }, TIMEOUT);

  test('reads the account', async () => {
    expect((await reader.owners()).map(BigInt)).toEqual([BigInt(owner.publicKey)]);
    expect(await reader.isOwner(owner.publicKey)).toBe(true);
    expect(await reader.supportsInterface(SRC6_ID)).toBe(true);
    expect(await reader.supportsInterface(SRC9_V2_ID)).toBe(true);
    expect(await reader.supportsInterface(SESSION_KEY_INTERFACE_ID)).toBe(true);
    expect((await reader.session(session.publicKey)).exists).toBe(false);
  }, TIMEOUT);

  test('an owner adds a second key, which can then act as owner', async () => {
    const second = newKeyPair();
    const epoch = await reader.sessionEpoch();
    const signature = signNewOwner(account, await reader.ownersAnchor(), second.privateKey);
    await asOwner([addOwnerCall(account, second.publicKey, signature)]);
    expect((await reader.owners()).map(BigInt)).toEqual([BigInt(owner.publicKey), BigInt(second.publicKey)]);
    expect(await reader.sessionEpoch()).toBe(epoch + 1);

    // The second key approves and then revokes a throwaway session.
    const throwaway = newKeyPair();
    const params = { ...sessionParams(), sessionPublicKey: throwaway.publicKey };
    await asOwner(createSessionCalls(account, params, [limit()]), second);
    expect((await reader.session(throwaway.publicKey)).exists).toBe(true);
    await asOwner([revokeSessionCall(account, throwaway.publicKey)], second);
    expect((await reader.session(throwaway.publicKey)).exists).toBe(false);

    // Removing it revokes sessions again and takes its signing power away.
    await asOwner([removeOwnerCall(account, second.publicKey)]);
    expect(await reader.isOwner(second.publicKey)).toBe(false);
    const call = ownerOutsideExecution({ chainId, account, calls: [ping()], ownerPrivateKey: second.privateKey, window: { executeBefore: session.validUntil } });
    expect(await refusal(call)).toContain('Kamui: invalid signature');
  }, TIMEOUT);

  test('an owner approves a scoped session with a spending limit', async () => {
    await asOwner(createSessionCalls(account, sessionParams(), [limit()]));
    const data = await reader.session(session.publicKey);
    expect(data).toMatchObject({ exists: true, maxCalls: 6, scopeEntries: 2, validUntil: session.validUntil });
    expect(await reader.isSessionCallAllowed(session.publicKey, target, 'ping')).toBe(true);
    expect(await reader.isSessionCallAllowed(session.publicKey, target, 'count')).toBe(false);
    expect(await reader.spendingPolicy(session.publicKey, target)).toMatchObject({ exists: true, maxPerCall: 100n, maxPerWindow: 150n, spentInWindow: 0n });
  }, TIMEOUT);

  test('sponsored session calls work within scope and limits, and are refused outside them', async () => {
    const before = await count();
    await relay(await sponsored([ping()]));
    await relay(await sponsored([spend(100)]));
    expect(await count()).toBe(before + 2);
    expect((await reader.spendingPolicy(session.publicKey, target)).spentInWindow).toBe(100n);

    expect(await refusal(await sponsored([spend(101)]))).toContain('Spending: over per-call limit');
    expect(await refusal(await sponsored([spend(51)]))).toContain('Spending: over window limit');
    const outOfScope: Call = { contractAddress: target, entrypoint: 'approve', calldata: ['0x1', '0x1', '0x0'] };
    expect(await refusal(await sponsored([outOfScope]))).toContain('Kamui: invalid session');
    expect(await refusal(await sponsored([removeOwnerCall(account, owner.publicKey)]))).toContain('Kamui: invalid session');

    // The next free nonce moved past the two that were used.
    expect((await nextSessionNonce(reader, session.publicKey, 6))!.offset).toBe(2);
    // A nonce outside the session's range is refused.
    const base = BigInt(await reader.sessionNonceBase(session.publicKey));
    const outside = sessionOutsideExecution({ chainId, account, calls: [ping()], session, nonce: num.toHex(base + 6n) });
    expect(await refusal(outside)).toContain('Kamui: invalid session');
  }, TIMEOUT);

  test('self-paid session transactions work, with fees estimated under validation', async () => {
    const sessionAccount = createSessionAccount({ provider, address: account, sessionPrivateKey: session.privateKey, validUntil: session.validUntil });
    const before = await count();
    const sent = await sessionAccount.execute(spend(50));
    const receipt = (await provider.waitForTransaction(sent.transaction_hash)) as any;
    expect(receipt.execution_status).toBe('SUCCEEDED');
    expect(await count()).toBe(before + 1);
    // Sponsored and self-paid spending share one window: 100 + 50.
    expect((await reader.spendingPolicy(session.publicKey, target)).spentInWindow).toBe(150n);
    expect(await reader.sessionNonceLimit(session.publicKey)).toBeGreaterThan(0);

    // Estimation runs validation, so refusals are visible before sending.
    await expect(sessionAccount.estimateInvokeFee(spend(1))).rejects.toThrow(/Spending: over window limit/);
    await expect(sessionAccount.estimateInvokeFee(removeOwnerCall(account, owner.publicKey))).rejects.toThrow();
  }, TIMEOUT);

  test('the account verifies owner and session messages through separate methods', async () => {
    const accepts = (signature: string[], data = signIn()) => verifySessionMessageSignature(provider, account, data, signature);

    // The session, in the format `sessionSignTypedData` produces.
    const bySession = sessionSignTypedData(connection(), signIn());
    expect(bySession).toHaveLength(4);
    expect(await accepts(bySession)).toBe(true);
    const sessionAccount = createSessionAccount({ provider, address: account, sessionPrivateKey: session.privateKey, validUntil: session.validUntil });
    expect(await sessionAccount.signMessage(signIn())).toEqual(bySession);

    // Check the legacy shape over the actual message hash at the owner-only entry point.
    const messageHash = typedDataHash(signIn(), account);
    const rawSignature = sessionSignature(messageHash, session);
    const raw = await provider.callContract({
      contractAddress: account,
      entrypoint: 'is_valid_signature',
      calldata: [messageHash, '0x4', ...rawSignature],
    });
    expect(BigInt(raw[0]!)).toBe(0n);
    expect(await accepts(rawSignature)).toBe(false);

    // Not for another message, not with another expiry, not from a key that is no session.
    expect(await accepts(bySession, signIn('0x9999'))).toBe(false);
    expect(await accepts([...bySession.slice(0, 3), num.toHex(session.validUntil + 1)])).toBe(false);
    const stranger = { ...newKeyPair(), validUntil: session.validUntil };
    expect(await accepts(sessionSignTypedData({ account, session: stranger }, signIn()))).toBe(false);
    // The hash commits to the account: a signature made for another account is refused.
    expect(await accepts(sessionSignTypedData({ account: target, session }, signIn()))).toBe(false);

    // An owner, as the keychain signs a sign-message request.
    expect(await verifyMessageSignature(provider, account, signIn(), ownerSignTypedData(signIn(), account, owner.privateKey))).toBe(true);
    expect(await verifyMessageSignature(provider, account, signIn(), bySession)).toBe(false);
    expect(await verifyMessageSignature(provider, account, signIn(), ownerSignTypedData(signIn(), account, newKeyPair().privateKey))).toBe(false);
  }, TIMEOUT);

  test('nonces used out of order are never handed out again', async () => {
    // Offsets 0 and 1 are used. Use 4, skipping 2 and 3: the account takes them in any order.
    const base = BigInt(await reader.sessionNonceBase(session.publicKey));
    await relay(sessionOutsideExecution({ chainId, account, calls: [ping()], session, nonce: num.toHex(base + 4n) }));
    expect((await nextSessionNonce(reader, session.publicKey, 6))!.offset).toBe(2);
    expect((await nextSessionNonce(reader, session.publicKey, 6, 0, { hint: 4 }))!.offset).toBe(5);
    await relay(sessionOutsideExecution({ chainId, account, calls: [ping()], session, nonce: num.toHex(base + 5n) }));
    // The end of the range is used; the two skipped nonces are still found.
    expect((await nextSessionNonce(reader, session.publicKey, 6, 0, { hint: 6 }))!.offset).toBe(2);
    expect((await nextSessionNonce(reader, session.publicKey, 6, 3))!.offset).toBe(3);
  }, TIMEOUT);

  test('an owner renews the session under the same key: more calls, a later deadline, usage starts again', async () => {
    const oldBase = BigInt(await reader.sessionNonceBase(session.publicKey));
    const renewed = { ...session, validUntil: session.validUntil + 3600 };
    await asOwner(createSessionCalls(account, { ...sessionParams(), validUntil: renewed.validUntil, maxCalls: 12 }, [limit()]));

    expect(await reader.session(session.publicKey)).toMatchObject({ exists: true, maxCalls: 12, validUntil: renewed.validUntil });
    const base = BigInt(await reader.sessionNonceBase(session.publicKey));
    expect(base).not.toBe(oldBase);
    expect(await reader.sessionNonceLimit(session.publicKey)).toBe(0);
    expect((await reader.spendingPolicy(session.publicKey, target)).spentInWindow).toBe(0n);

    // The app's connection, as `finishConnect` leaves it after a renewal, with a stale memory
    // of the old range thrown in: the new base makes `sessionCall` drop it.
    const connection: Connection = {
      account,
      chainId,
      classHash: '0x0',
      session: { ...renewed, maxCalls: 12, nonces: { base: num.toHex(oldBase), next: 6, exhausted: true } },
    };
    const before = await count();
    for (const offset of [0, 1, 2]) {
      const prepared = (await sessionCall(connection, [ping()], provider))!;
      expect(prepared.offset).toBe(offset);
      await relay(prepared.call);
    }
    expect(await count()).toBe(before + 3);
    expect(connection.session.nonces).toEqual({ base: num.toHex(base), next: 3 });

    // What was signed for the old session is dead: its deadline, and its nonces.
    expect(await refusal(sessionOutsideExecution({ chainId, account, calls: [ping()], session, nonce: num.toHex(oldBase + 2n) }))).toContain('Kamui: invalid session');
    expect(await refusal(sessionOutsideExecution({ chainId, account, calls: [ping()], session: renewed, nonce: num.toHex(oldBase + 2n) }))).toContain('Kamui: invalid session');
    // The new range ends at the new `maxCalls`.
    expect(await refusal(sessionOutsideExecution({ chainId, account, calls: [ping()], session: renewed, nonce: num.toHex(base + 11n) }))).toBeNull();
    expect(await refusal(sessionOutsideExecution({ chainId, account, calls: [ping()], session: renewed, nonce: num.toHex(base + 12n) }))).toContain('Kamui: invalid session');
  }, TIMEOUT);

  test('an owner adds a key and keeps the session', async () => {
    const renewed = { ...session, validUntil: session.validUntil + 3600 };
    const authenticator = new SoftwarePasskeys();
    const entry = await authenticator.enroll();
    const passkey = passkeyOwnerSigner({ credentialId: entry.id, publicKey: entry.publicKey, rpId: RP_ID, origin: ORIGIN, credentials: authenticator });
    const before = await count();
    await asOwner([addOwnerKeepSessionsCall(account, passkey.kind, passkey.pubkey, await signNewOwnerWith(passkey, account, await reader.ownersAnchor()))]);
    expect(await reader.ownerSlot(passkey.kind, passkey.pubkey)).not.toBeNull();
    expect((await reader.session(session.publicKey)).exists).toBe(true);
    const base = BigInt(await reader.sessionNonceBase(session.publicKey));
    await relay(sessionOutsideExecution({ chainId, account, calls: [ping()], session: renewed, nonce: num.toHex(base + 5n) }));
    expect(await count()).toBe(before + 1);
    // Out again, which ends every session; the next test wants a live one.
    await asOwner([removeOwnerOfKindCall(account, passkey.kind, passkey.pubkey)]);
    expect((await reader.session(session.publicKey)).exists).toBe(false);
    await asOwner(createSessionCalls(account, { ...sessionParams(), validUntil: renewed.validUntil, maxCalls: 12 }, [limit()]));
  }, TIMEOUT);

  test('an owner change kills the session', async () => {
    // The session was renewed above: its signatures carry the renewed deadline, and one made
    // with the deadline from before the renewal is already refused.
    const renewed = { ...session, validUntil: session.validUntil + 3600 };
    expect(await verifySessionMessageSignature(provider, account, signIn(), sessionSignTypedData(connection(), signIn()))).toBe(false);
    const stillValid = sessionSignTypedData({ account, session: renewed }, signIn());
    expect(await verifySessionMessageSignature(provider, account, signIn(), stillValid)).toBe(true);
    const third = newKeyPair();
    await asOwner([addOwnerCall(account, third.publicKey, signNewOwner(account, await reader.ownersAnchor(), third.privateKey))]);
    expect((await reader.session(session.publicKey)).exists).toBe(false);
    expect(await refusal(await sponsored([ping()], 2))).toContain('Kamui: invalid session');
    // Its message signatures stop verifying too; the owner's still do.
    expect(await verifySessionMessageSignature(provider, account, signIn(), stillValid)).toBe(false);
    expect(await verifyMessageSignature(provider, account, signIn(), ownerSignTypedData(signIn(), account, owner.privateKey))).toBe(true);
  }, TIMEOUT);

  test('a passkey and a Starknet wallet become owners and sign self-paid, sponsored and message signatures', async () => {
    const window = { executeBefore: Math.floor(Date.now() / 1000) + 3600 };
    const authenticator = new SoftwarePasskeys();
    const entry = await authenticator.enroll();
    const passkey = passkeyOwnerSigner({ credentialId: entry.id, publicKey: entry.publicKey, rpId: RP_ID, origin: ORIGIN, credentials: authenticator });

    // The device key adds the passkey; the passkey's acceptance is its own signature over the anchor.
    const epoch = await reader.sessionEpoch();
    const acceptance = await signNewOwnerWith(passkey, account, await reader.ownersAnchor());
    await asOwner([addOwnerOfKindCall(account, passkey.kind, passkey.pubkey, acceptance)]);
    const slot = await reader.ownerSlot(passkey.kind, passkey.pubkey);
    expect(slot).not.toBeNull();
    expect(await reader.ownerAt(slot!)).toEqual({ slot: slot!, kind: passkey.kind, pubkey: passkey.pubkey });
    expect((await reader.owners()).map(BigInt)).toContain(BigInt(ownerKey(passkey.kind, passkey.pubkey)));
    expect(await reader.sessionEpoch()).toBe(epoch + 1);
    expect(BigInt(await reader.verifierClass(passkey.kind))).not.toBe(0n);
    expect(entry.counter).toBe(1);

    // Self-paid: the estimate runs with a placeholder (no prompt) and the validation gas added;
    // the receipt stays under the bound and the passkey was asked exactly once.
    const owned = createOwnerAccount({ provider, address: account, owner: passkey, slot: slot! });
    const before = await count();
    const estimate = await owned.estimateInvokeFee(ping());
    expect(entry.counter).toBe(1);
    const sent = await owned.execute(ping());
    const receipt = (await provider.waitForTransaction(sent.transaction_hash)) as any;
    expect(receipt.execution_status).toBe('SUCCEEDED');
    expect(entry.counter).toBe(2);
    expect(await count()).toBe(before + 1);
    const used = BigInt(receipt.execution_resources.l2_gas);
    expect(used).toBeLessThanOrEqual(estimate.resourceBounds.l2_gas.max_amount);
    expect(used).toBeGreaterThan(OWNER_VALIDATE_GAS[OWNER_KINDS.STARK]);

    // Sponsored, and typed data (bound to the slot: the same payload under another slot is refused).
    await relay(await ownerOutsideExecutionWith({ chainId, account, calls: [ping()], signer: passkey, slot: slot!, window }));
    expect(await count()).toBe(before + 2);
    const signature = await ownerSignTypedDataWith(signIn(), account, passkey, slot!);
    expect(await verifyMessageSignature(provider, account, signIn(), signature)).toBe(true);
    expect(await verifyMessageSignature(provider, account, signIn('0x9999'), signature)).toBe(false);
    expect(await verifyMessageSignature(provider, account, signIn(), await ownerSignTypedDataWith(signIn(), account, passkey, 0))).toBe(false);

    // A Starknet wallet (a Stark key behind wallet_signTypedData) becomes a co-owner and sends a sponsored call.
    const walletKey = newKeyPair();
    const walletAddress = '0x123abc';
    const wallet = walletOwnerSigner({
      account,
      chainId,
      starkPublicKey: walletKey.publicKey,
      walletAddress,
      signTypedData: async (data) => {
        const { r, s } = ec.starkCurve.sign(snip12.getMessageHash(data, walletAddress), walletKey.privateKey);
        return [num.toHex(r), num.toHex(s)];
      },
    });
    await asOwner([addOwnerOfKindCall(account, wallet.kind, wallet.pubkey, await signNewOwnerWith(wallet, account, await reader.ownersAnchor()))]);
    const walletSlot = await reader.ownerSlot(wallet.kind, wallet.pubkey);
    expect(walletSlot).not.toBeNull();
    await relay(await ownerOutsideExecutionWith({ chainId, account, calls: [ping()], signer: wallet, slot: walletSlot!, window }));
    expect(await count()).toBe(before + 3);

    // The wallet removes the passkey, which then signs nothing.
    await relay(await ownerOutsideExecutionWith({ chainId, account, calls: [removeOwnerOfKindCall(account, passkey.kind, passkey.pubkey)], signer: wallet, slot: walletSlot!, window }));
    expect(await reader.ownerSlot(passkey.kind, passkey.pubkey)).toBeNull();
    const dead = await ownerOutsideExecutionWith({ chainId, account, calls: [ping()], signer: passkey, slot: slot!, window });
    expect(await refusal(dead)).toContain('invalid signature');
  }, TIMEOUT);
  test('an Ethereum key becomes an owner using the pinned EIP-191 verifier', async () => {
    // Windows come from the chain's clock: a devnet kept between runs may be ahead of this machine.
    const later = async () => ({ executeBefore: Number(((await provider.getBlock('latest')) as any).timestamp) + 3600 });
    const asOwnerLater = async (calls: Call[]) => relay(ownerOutsideExecution({ chainId, account, calls, ownerPrivateKey: owner.privateKey, window: await later() }));
    const kind = OWNER_KINDS.EIP191_SECP256K1;
    expect(BigInt(await reader.verifierClass(kind))).not.toBe(0n);

    // An Ethereum key behind personal_sign: the acceptance reveals its public key.
    const priv = secp256k1.utils.randomSecretKey();
    const pub = secp256k1.getPublicKey(priv, false);
    const address = '0x' + Buffer.from(keccak_256(pub.subarray(1)).subarray(12)).toString('hex');
    let prompts = 0;
    const ethereum = {
      async request({ method, params }: { method: string; params?: unknown[] }) {
        if (method !== 'personal_sign') throw new Error(method);
        prompts++;
        // noble 2 hashes the message itself unless told not to: the digest is already keccak.
        const sig = secp256k1.sign(eip191Digest(params![0] as string), priv, { prehash: false, lowS: true, format: 'recovered' });
        const bytes = new Uint8Array(65);
        bytes.set(sig.subarray(1), 0);
        bytes[64] = 27 + sig[0]!;
        return '0x' + Buffer.from(bytes).toString('hex');
      },
    };
    const evm = evmOwnerSigner({ provider: ethereum, address });
    const acceptance = await signNewOwnerWith(evm, account, await reader.ownersAnchor());
    expect(evm.pubkey).toEqual(evmPubkeyFelts({ x: BigInt('0x' + Buffer.from(pub.subarray(1, 33)).toString('hex')), y: BigInt('0x' + Buffer.from(pub.subarray(33)).toString('hex')) }));
    await asOwnerLater([addOwnerOfKindCall(account, evm.kind, evm.pubkey, acceptance)]);
    const slot = await reader.ownerSlot(evm.kind, evm.pubkey);
    expect(slot).not.toBeNull();

    // Self-paid: one prompt for the transaction, none for the estimate; the receipt under the bound.
    const owned = createOwnerAccount({ provider, address: account, owner: evm, slot: slot! });
    const before = await count();
    const promptsBefore = prompts;
    const estimate = await owned.estimateInvokeFee(ping());
    expect(prompts).toBe(promptsBefore);
    const sent = await owned.execute(ping());
    const paid = (await provider.waitForTransaction(sent.transaction_hash)) as any;
    expect(paid.execution_status).toBe('SUCCEEDED');
    expect(prompts).toBe(promptsBefore + 1);
    expect(await count()).toBe(before + 1);
    const used = BigInt(paid.execution_resources.l2_gas);
    console.log(`EIP-191 owner transaction: ${used} L2 gas (OWNER_VALIDATE_GAS ${OWNER_VALIDATE_GAS[kind]})`);
    expect(used).toBeLessThanOrEqual(estimate.resourceBounds.l2_gas.max_amount);
    expect(used).toBeLessThan(OWNER_VALIDATE_GAS[kind]);

    // Sponsored, and a message signature; the same payload under another slot is refused.
    await relay(await ownerOutsideExecutionWith({ chainId, account, calls: [ping()], signer: evm, slot: slot!, window: await later() }));
    expect(await count()).toBe(before + 2);
    const signature = await ownerSignTypedDataWith(signIn(), account, evm, slot!);
    expect(await verifyMessageSignature(provider, account, signIn(), signature)).toBe(true);
    expect(await verifyMessageSignature(provider, account, signIn('0x9999'), signature)).toBe(false);

    // The device key removes the Ethereum owner, which then signs nothing.
    await asOwnerLater([removeOwnerOfKindCall(account, evm.kind, evm.pubkey)]);
    expect(await reader.ownerSlot(evm.kind, evm.pubkey)).toBeNull();
    const dead = await ownerOutsideExecutionWith({ chainId, account, calls: [ping()], signer: evm, slot: slot!, window: await later() });
    expect(await refusal(dead)).toContain('invalid signature');
  }, TIMEOUT);
  test('a Starknet wallet becomes a guardian through the registry, approves a recovery, the owner vetoes one and the next finalizes', async () => {
    const later = async () => ({ executeBefore: Number(((await provider.getBlock('latest')) as any).timestamp) + 3600 });
    const now = async () => Number(((await provider.getBlock('latest')) as any).timestamp);
    const asOwnerLater = async (calls: Call[]) => relay(ownerOutsideExecution({ chainId, account, calls, ownerPrivateKey: owner.privateKey, window: await later() }));
    const relayerCall = async (call: Call) => {
      const { transaction_hash } = await relayer.execute(call);
      return (await provider.waitForTransaction(transaction_hash)) as any;
    };
    // The guardian is a Starknet wallet (a Stark key behind wallet_signTypedData), weight 1.
    const walletKey = newKeyPair();
    const walletAddress = '0x9abc';
    const guardian = walletOwnerSigner({
      account, chainId, starkPublicKey: walletKey.publicKey, walletAddress,
      signTypedData: async (data) => { const { r, s } = ec.starkCurve.sign(snip12.getMessageHash(data, walletAddress), walletKey.privateKey); return [num.toHex(r), num.toHex(s)]; },
    });
    expect(await reader.guardians()).toEqual([]);
    const proposed = await relayerCall(ownerOutsideExecution({ chainId, account, calls: [proposeAddGuardianCall(account, guardian.kind, guardian.pubkey, 1)], ownerPrivateKey: owner.privateKey, window: await later() }));
    expect(proposed.execution_status).toBe('SUCCEEDED');
    const [op] = proposedOps(account, proposed);
    expect(op!.kind).toBe('ADD_GUARDIAN');
    const count = (await reader.pendingOp(guardianOpId({ add: { kind: guardian.kind, pubkey: guardian.pubkey, weight: 1 } }, 0))).kind ? 0 : 1;
    expect(BigInt(guardianOpId({ add: { kind: guardian.kind, pubkey: guardian.pubkey, weight: 1 } }, count))).toBe(BigInt(op!.opId));
    expect(await refusal(executeAddGuardianCall(account, op!.opId, guardian.kind, guardian.pubkey, 1))).toContain('timelock not met');
    await rpc('devnet_increaseTime', { time: GUARDIAN_ADD_TIMELOCK_SECONDS + 1 });
    await relay(executeAddGuardianCall(account, op!.opId, guardian.kind, guardian.pubkey, 1));
    const guardians = await reader.guardians();
    expect(guardians).toEqual([{ id: 0, kind: guardian.kind, pubkey: guardian.pubkey, weight: 1 }]);
    expect(await reader.guardianThreshold()).toBe(1);

    // The guardian approves a recovery onto a new device key; anyone (the relayer) initiates it.
    const newDevice = newKeyPair();
    const expiresAt = (await now()) + 3600;
    const recoveryHash = await reader.guardianRecoveryHash(OWNER_KINDS.STARK, [newDevice.publicKey], expiresAt);
    const approval = { guardianId: 0, signature: await signGuardianApprovalWith(guardian, recoveryHash) };
    const started = await relayerCall(initiateGuardianRecoveryCall(account, OWNER_KINDS.STARK, [newDevice.publicKey], expiresAt, [approval]));
    expect(started.execution_status).toBe('SUCCEEDED');
    let pending = await reader.pendingGuardianRecovery();
    expect(pending.active).toBe(true);
    expect(pending.readyAt).toBeGreaterThan(await now());
    // The owner vetoes it.
    await asOwnerLater([cancelGuardianRecoveryCall(account)]);
    expect((await reader.pendingGuardianRecovery()).active).toBe(false);
    // The same approval is worthless now: the nonce moved.
    expect(await refusal(initiateGuardianRecoveryCall(account, OWNER_KINDS.STARK, [newDevice.publicKey], expiresAt, [approval]))).not.toBeNull();

    // Twelve hours later the guardian starts again; seven days later anyone finalizes; the new key is an owner.
    await rpc('devnet_increaseTime', { time: 43_200 + 1 });
    const expiresAt2 = (await now()) + 3600;
    const hash2 = await reader.guardianRecoveryHash(OWNER_KINDS.STARK, [newDevice.publicKey], expiresAt2);
    await relay(initiateGuardianRecoveryCall(account, OWNER_KINDS.STARK, [newDevice.publicKey], expiresAt2, [{ guardianId: 0, signature: await signGuardianApprovalWith(guardian, hash2) }]));
    pending = await reader.pendingGuardianRecovery();
    expect(pending.active).toBe(true);
    expect(await refusal(finalizeGuardianRecoveryCall(account, OWNER_KINDS.STARK, [newDevice.publicKey]))).not.toBeNull();
    await rpc('devnet_increaseTime', { time: GUARDIAN_RECOVERY_DELAY_SECONDS + 1 });
    const epoch = await reader.sessionEpoch();
    await relay(finalizeGuardianRecoveryCall(account, OWNER_KINDS.STARK, [newDevice.publicKey]));
    expect(await reader.isOwner(newDevice.publicKey)).toBe(true);
    expect(await reader.sessionEpoch()).toBe(epoch + 1);
    expect((await reader.pendingGuardianRecovery()).active).toBe(false);
    // The recovered key acts as an owner.
    const before = await count2();
    await relay(ownerOutsideExecution({ chainId, account, calls: [ping()], ownerPrivateKey: newDevice.privateKey, window: await later() }));
    expect(await count2()).toBe(before + 1);
  }, TIMEOUT);
});
