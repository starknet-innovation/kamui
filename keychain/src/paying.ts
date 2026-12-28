// Who pays for a change to the account. Kamui does, through /wallet/sponsor, until its budget is
// spent. The page then offers to pay the network fee from the account's own STRK, names the most
// it can cost, and sends nothing without a yes. An account that holds too little STRK, or a fee
// that cannot be worked out, leaves the refusal as it is, with when to try again.
//
// The account sends itself the call the owner already signed (`execute_from_outside_v2`). It keeps
// its nonce, so the account accepts it once, whoever pays for it. The account then checks two
// signatures, which with a passkey doubles the fee: removing a device or ending sessions, which does
// no harm twice, is sent as its plain calls instead.
import type { Account, Call } from 'starknet';
import { KamuiSponsorError, OwnerAccount, STRK_ADDRESS, formatTokenAmount, sponsor } from '../../sdk/src';
import { readBalances } from './balances';
import { ltr } from './bidi';
import { config, provider } from './context';
import { explain, neverSent } from './explain';
import { t } from './i18n';
import type { Signing } from './owner';
import { feeCeiling, likelyFee, roundedUp, windowOpen } from './fees';
import { formatAmount } from './time';
import { ask, status } from './ui';

type Signed = Awaited<ReturnType<Account['getSignedTransaction']>>;

/** The refusals that say a budget of Kamui's is spent, and nothing else is wrong. */
const BUDGET_SPENT = new Set(['FUNDING_CAP', 'ACCOUNT_FUNDING_CAP', 'NFT_FUNDING_CAP', 'ACCOUNT_NFT_FUNDING_CAP']);

/** Changes that may safely be asked for again after a lost answer. */
const REPEATABLE = new Set(['remove_owner', 'revoke_session_key', 'revoke_all_sessions']);

const strk = (fri: bigint) => ltr(`${formatAmount(formatTokenAmount(roundedUp(fri), 18))} STRK`);

/** The transaction that carries `calls`, ready to sign, and what it costs. Null when the account cannot pay for it. */
async function quote(signing: Signing, account: string, calls: Call[]) {
  const [held] = await readBalances(account, [STRK_ADDRESS]);
  if (!held || held.unreadable || held.balance === 0n) return null;
  const payer = await signing.payer();
  const nonce = await payer.getNonce();
  // The estimate runs the change: one the account would refuse fails here, before any fee.
  const estimate = await payer.estimateInvokeFee(calls, { nonce, tip: 0n });
  const most = feeCeiling(estimate.resourceBounds);
  // Starknet takes a transaction only from an account that holds the most it can cost.
  if (held.balance < most) return null;
  return {
    about: likelyFee(estimate.resourceBounds, payer instanceof OwnerAccount ? payer.validateGas : 0n),
    most,
    sign: () => payer.getSignedTransaction(calls, { nonce, tip: 0n, resourceBounds: estimate.resourceBounds }),
  };
}

/**
 * Sends a signed change of the account to `url`, and offers to pay for it from the account when
 * Kamui's budget is spent. Returns the transaction's hash; throws Kamui's refusal when the account
 * cannot pay or the user says no. `calls` are what `call` carries, for a change
 * that is not kept and sent again after a lost answer (submissions.ts does that).
 */
export async function sendChange(signing: Signing, url: string, call: Call, calls?: Call[]): Promise<string> {
  try {
    return await sponsor(url, call);
  } catch (refusal) {
    // A site's own transaction is not the account's change, and has its own budget.
    if (url !== `${config.apiUrl}/wallet/sponsor`) throw refusal;
    if (!(refusal instanceof KamuiSponsorError) || !BUDGET_SPENT.has(refusal.code)) throw refusal;
    const plain = calls?.every(({ entrypoint }) => REPEATABLE.has(entrypoint)) ? calls : undefined;
    const offer = await quote(signing, call.contractAddress, plain ?? [call]).catch((error) => {
      console.warn('the fee could not be worked out:', (error as Error).message);
      return null;
    });
    if (!offer) throw refusal;
    status('');
    const most = strk(offer.most);
    if (!(await ask(`${explain(refusal).title} ${t.payFeeQuestion(strk(offer.about), most)}`, t.yesPayFee(most))))
      throw refusal;
    status(t.payingFee);
    return submit(offer.sign, () => plain !== undefined || windowOpen(call));
  }
}

/** Signs, then sends if `inTime` still says so. Until the node is asked, a failure (a passkey prompt cancelled) means nothing went out. */
async function submit(sign: () => Promise<Signed>, inTime: () => boolean): Promise<string> {
  // Past its window the account refuses the call, and would still pay for the refusal. Looked at
  // before a prompt that would be for nothing, and again after it: a passkey may take a minute.
  const checkTime = () => {
    if (!inTime()) throw new Error(t.payFeeTooLate);
  };
  let signed: Signed;
  try {
    checkTime();
    signed = await sign();
    checkTime();
  } catch (error) {
    throw neverSent(error as Error);
  }
  try {
    return (await provider.invokeSignedTx(signed)).transaction_hash;
  } catch (error) {
    throw new Error(t.payFeeUncertain, { cause: error });
  }
}
