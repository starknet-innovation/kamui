// Self-paid transactions signed by an owner of any kind: a starknet.js Account whose signature is
// the owner envelope. See `signers.ts` for the signers and contracts/src/owners.cairo for the
// envelope.
import { Account, Signer, type AccountOptions, type AllowArray, type Call, type EstimateFeeResponseOverhead, type Signature, type UniversalDetails } from 'starknet';
import { OWNER_VALIDATE_GAS, ownerEnvelope, placeholderPayload, type OwnerSigner } from './signers.js';

/** Signs transaction and message hashes as `[tag, slot, kind, payload...]`, asking the owner for the payload. */
export class EnvelopeSigner extends Signer {
  constructor(
    readonly owner: OwnerSigner,
    readonly slot: number,
  ) {
    super('0x1'); // never used: every signature goes through `signRaw`
  }

  protected override async signRaw(msgHash: string): Promise<Signature> {
    return ownerEnvelope(this.slot, this.owner.kind, await this.owner.sign(msgHash));
  }
}

/** An envelope of the right shape with a meaningless payload, for estimates that skip validation. */
class PlaceholderSigner extends Signer {
  constructor(
    private readonly kind: string,
    private readonly slot: number,
  ) {
    super('0x1');
  }

  protected override async signRaw(): Promise<Signature> {
    return ownerEnvelope(this.slot, this.kind, placeholderPayload(this.kind));
  }
}

/**
 * An account driven by an owner of any kind.
 *
 * A fee estimate normally signs the transaction too (a query version of it), and for a passkey
 * that is a second authenticator prompt for every transaction. So the estimate here runs with a
 * placeholder signature and validation skipped, and adds the L2 gas `__validate__` costs for the
 * kind (`OWNER_VALIDATE_GAS`) to the bounds. The real signature is asked for once, at `execute`.
 */
export class OwnerAccount extends Account {
  /**
   * The same account with the placeholder signer, used only for estimates. A separate instance
   * rather than swapping `this.signer` across an await, so overlapping estimates and an `execute`
   * never see the placeholder.
   */
  private readonly estimator: Account;

  constructor(
    options: Omit<AccountOptions, 'signer'>,
    readonly owner: OwnerSigner,
    readonly slot: number,
    readonly validateGas: bigint = OWNER_VALIDATE_GAS[owner.kind] ?? 0n,
  ) {
    super({ ...options, signer: new EnvelopeSigner(owner, slot) });
    this.estimator = new Account({ ...options, provider: this.provider, signer: new PlaceholderSigner(owner.kind, slot) });
  }

  override async estimateInvokeFee(calls: AllowArray<Call>, details: UniversalDetails = {}): Promise<EstimateFeeResponseOverhead> {
    const estimate = await this.estimator.estimateInvokeFee(calls, { ...details, skipValidate: true });
    const l2 = estimate.resourceBounds.l2_gas;
    return {
      ...estimate,
      overall_fee: estimate.overall_fee + this.validateGas * l2.max_price_per_unit,
      resourceBounds: { ...estimate.resourceBounds, l2_gas: { ...l2, max_amount: l2.max_amount + this.validateGas } },
    };
  }
}

export function createOwnerAccount(args: {
  provider: AccountOptions['provider'];
  address: string;
  owner: OwnerSigner;
  /** The owner's slot, from `KamuiReader.ownerSlot`. */
  slot: number;
  validateGas?: bigint;
}): OwnerAccount {
  return new OwnerAccount({ provider: args.provider, address: args.address }, args.owner, args.slot, args.validateGas);
}
