// Guardian calls and op ids: pure functions checked against the contract's recipes.
import { describe, expect, test } from 'bun:test';
import { hash } from 'starknet';
import {
  GUARDIAN_ADD_TIMELOCK_SECONDS,
  GUARDIAN_RECOVERY_DELAY_SECONDS,
  OWNER_KINDS,
  cancelGuardianRecoveryCall,
  executeAddGuardianCall,
  finalizeGuardianRecoveryCall,
  guardianOpId,
  initiateGuardianRecoveryCall,
  ownerCommitment,
  proposeAddGuardianCall,
  proposeGuardianThresholdCall,
  proposeRemoveGuardianCall,
  signGuardianApprovalWith,
  starkOwnerSigner,
  newKeyPair,
} from '../src';
import { shortStringFelt } from '../src/utils';

const ACCOUNT = '0x222c6332e5b184b8b0ff1016ca6d7cb54a169221b65700cff35ff637e055b3e';
const tag = (t: string) => shortStringFelt(t);

describe('guardians', () => {
  test('calls carry spans and scalars the way the contract reads them', () => {
    const pubkey = ['0x11', '0x22'];
    expect(proposeAddGuardianCall(ACCOUNT, OWNER_KINDS.STARK_SNIP12, pubkey, 1)).toEqual({ contractAddress: ACCOUNT, entrypoint: 'propose_add_guardian', calldata: [OWNER_KINDS.STARK_SNIP12, '0x2', '0x11', '0x22', '0x1'] });
    expect(executeAddGuardianCall(ACCOUNT, '0x77', OWNER_KINDS.STARK_SNIP12, pubkey, 2).calldata).toEqual(['0x77', OWNER_KINDS.STARK_SNIP12, '0x2', '0x11', '0x22', '0x2']);
    expect(proposeRemoveGuardianCall(ACCOUNT, 3).calldata).toEqual(['0x3']);
    expect(proposeGuardianThresholdCall(ACCOUNT, 2).calldata).toEqual(['0x2']);
    expect(cancelGuardianRecoveryCall(ACCOUNT).calldata).toEqual([]);
    expect(finalizeGuardianRecoveryCall(ACCOUNT, OWNER_KINDS.STARK, ['0xabc']).calldata).toEqual([OWNER_KINDS.STARK, '0x1', '0xabc']);
    const approvals = [{ guardianId: 0, signature: ['0x1', '0x2'] }, { guardianId: 1, signature: ['0x3', '0x4', '0x5'] }];
    expect(initiateGuardianRecoveryCall(ACCOUNT, OWNER_KINDS.STARK, ['0xabc'], 1_800_000_000, approvals).calldata).toEqual([
      OWNER_KINDS.STARK, '0x1', '0xabc', '0x' + (1_800_000_000).toString(16), '0x2', '0x0', '0x2', '0x1', '0x2', '0x1', '0x3', '0x3', '0x4', '0x5',
    ]);
    expect(GUARDIAN_ADD_TIMELOCK_SECONDS).toBe(172_800);
    expect(GUARDIAN_RECOVERY_DELAY_SECONDS).toBe(604_800);
  });

  test('op ids follow poseidon(kind tag, payload, count) with the contract payload recipes', () => {
    const pubkey = ['0x11', '0x22'];
    const commitment = ownerCommitment(OWNER_KINDS.STARK_SNIP12, pubkey);
    const add = hash.computePoseidonHashOnElements([tag('add'), commitment, '0x1']);
    expect(BigInt(guardianOpId({ add: { kind: OWNER_KINDS.STARK_SNIP12, pubkey, weight: 1 } }, 0))).toBe(BigInt(hash.computePoseidonHashOnElements([tag('ADD_GUARDIAN'), add, '0x0'])));
    const remove = hash.computePoseidonHashOnElements([tag('remove'), '0x3', commitment]);
    expect(BigInt(guardianOpId({ remove: { guardianId: 3, kind: OWNER_KINDS.STARK_SNIP12, pubkey } }, 5))).toBe(BigInt(hash.computePoseidonHashOnElements([tag('REMOVE_GUARDIAN'), remove, '0x5'])));
    const threshold = hash.computePoseidonHashOnElements([tag('threshold'), '0x2']);
    expect(BigInt(guardianOpId({ threshold: 2 }, 1))).toBe(BigInt(hash.computePoseidonHashOnElements([tag('GUARDIAN_THRESHOLD'), threshold, '0x1'])));
    expect(guardianOpId({ threshold: 2 }, 1)).not.toBe(guardianOpId({ threshold: 2 }, 2));
  });

  test('an approval is the guardian kind\'s bare payload over the recovery hash', async () => {
    const key = newKeyPair();
    const signer = starkOwnerSigner(key.privateKey);
    const signature = await signGuardianApprovalWith(signer, '0x1234');
    expect(signature).toHaveLength(2);
  });
});
