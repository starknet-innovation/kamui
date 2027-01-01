// A guardian who is somewhere else: the owner shares an invitation, the friend accepts it with their
// wallet and sends back an acceptance, and the owner opens that where they are signed in. Both see a
// code made from the friend's key, so nobody who saw the invitation can take the friend's place.
import {
  KamuiReader,
  MAX_GUARDIANS,
  OWNER_KINDS,
  ownerKey,
  type GuardianRecord,
  type OwnerRecord,
} from '../../sdk/src';
import { actionsFor } from './account-actions';
import { isKnownClass } from './account-classes';
import { isolate, ltr } from './bidi';
import { provider } from './context';
import {
  acceptanceCode,
  guardianLink,
  readGuardianLinks,
  type GuardianAcceptance,
  type GuardianInvitation,
} from './guardian-links';
import { keepAnswer, keptAnswer, leave, showAnswer, showRefusal, tickFirst, type Resume } from './guardian-tab';
import { ethereumWalletGuardian, guardianCalls, readGuardians, starknetWalletGuardian } from './guardians';
import { candidateLabel, guardianCandidates, readAccount } from './home-controller';
import { t } from './i18n';
import { signingFor } from './owner';
import { copyText, hasShareMenu, shareText } from './share';
import { button, checkCodeBox, el, errorNode, sameFelt, short, show, stacked, status, title } from './ui';
import {
  loadGuardianCandidates,
  loadLogin,
  saveGuardianCandidates,
  saveSignCount,
  type AccountRecord,
  type GuardianCandidate,
} from './vault';
import { ethereumProvider, starknetWallets } from './wallets';

const note = (text: string) => el('p', text, 'note');
const accountNote = (account: string) => note(t.accountShort(ltr(short(account))));
const refusal = (words: string) => errorNode(new Error(words));

/** Copies the link this tab was opened with, to open it somewhere else. */
const copyThis = (link: GuardianInvitation | GuardianAcceptance) =>
  button(
    t.copyLink,
    async (): Promise<false> => {
      await copyText(guardianLink(location.origin, link));
      status(t.linkCopied);
      return false;
    },
    true,
  );

//
// The owner invites
//

/** The invitation holds the account and nothing else, so one link serves several friends. */
export function showInvitation({ chainId, account }: AccountRecord, back: Resume): void {
  // The whole address: somebody who lost every device finds it in a guardian's chat.
  const message = `${t.inviteMessage(account)}\n${guardianLink(location.origin, { kind: 'invitation', chainId, account })}`;
  const copy = button(
    t.copyLink,
    async (): Promise<false> => {
      await copyText(message);
      status(t.linkCopied);
      return false;
    },
    !hasShareMenu(),
  );
  const share = button(
    t.shareInvitation,
    async (): Promise<false> => {
      const what = await shareText(message);
      if (what === 'copied') status(t.linkCopied);
      if (what === 'shared') share.textContent = t.shareInvitationAgain;
      return false;
    },
    true,
  );
  show(
    title(t.inviteGuardian),
    el('p', t.inviteIntro, 'note'),
    note(t.inviteNext),
    stacked(...(hasShareMenu() ? [share] : []), copy, button(t.back, back)),
  );
}

//
// The friend accepts
//

type Invited = { guardians: GuardianRecord[]; owners: OwnerRecord[]; takesEthereum: boolean };

/** The account as it is now, or the reason nobody can become its guardian. */
async function readInvitation(link: GuardianInvitation): Promise<Invited | string> {
  let classHash: string;
  try {
    classHash = await provider.getClassHashAt(link.account);
  } catch {
    return t.noAccountAtAddress;
  }
  if (!isKnownClass(classHash)) return t.accountOtherVersion;
  const reader = new KamuiReader(provider, link.account);
  const [guardians, { owners, ethereumSupport }] = await Promise.all([reader.guardians(), readAccount(reader, true)]);
  if (guardians.length >= MAX_GUARDIANS) return t.invitedTooLate;
  return { guardians, owners, takesEthereum: ethereumSupport === 'supported' };
}

const listed = (
  list: { kind: string; pubkey: string[] }[],
  { kind, pubkey }: Pick<GuardianCandidate, 'kind' | 'pubkey'>,
) => list.some((one) => sameFelt(ownerKey(one.kind, one.pubkey), ownerKey(kind, pubkey)));

export async function showInvited(link: GuardianInvitation, resume: Resume): Promise<void> {
  const kept = readGuardianLinks(keptAnswer() ?? '')[0];
  if (kept?.kind === 'acceptance') return showAccepted(kept, resume);
  status(t.readingTheAccount);
  const account = accountNote(link.account);
  let invited: Invited | string;
  try {
    invited = await readInvitation(link);
  } catch (error) {
    const again = button(t.checkAgain, () => showInvited(link, resume), true);
    return showRefusal(t.invitedTitle, [account, errorNode(error)], resume, again);
  }
  if (typeof invited === 'string') return showRefusal(t.invitedTitle, [account, refusal(invited)], resume);
  const { guardians, owners, takesEthereum } = invited;
  const [wallets, ethereum] = [await starknetWallets(), ethereumProvider()];
  if (!wallets.length && !(ethereum && takesEthereum)) {
    const words = ethereum ? t.invitedNeedsStarknet : t.noWalletForLink;
    return showRefusal(t.invitedTitle, [account, refusal(words)], resume, copyThis(link));
  }
  const accept = (words: string, ask: () => Promise<GuardianCandidate | null>) =>
    button(words, async () => {
      status(t.approveInWallet);
      const mine = await ask();
      if (!mine) throw new Error(t.noEthereumWallet);
      if (listed(guardians, mine)) throw new Error(t.invitedAlready);
      if (listed(owners, mine)) throw new Error(t.invitedIsOwner);
      const { chainId, account } = link;
      const answer = { kind: 'acceptance', chainId, account, guardianKind: mine.kind, pubkey: mine.pubkey } as const;
      keepAnswer(guardianLink(location.origin, answer));
      showAccepted(answer, resume);
    });
  const choices = wallets.map((wallet) =>
    accept(t.acceptWith(isolate(wallet.name)), () => starknetWalletGuardian(wallet, link.chainId, link.account)),
  );
  if (ethereum && takesEthereum) choices.push(accept(t.acceptWithEthereum, () => ethereumWalletGuardian(link.account)));
  choices[0]!.classList.add('primary');
  show(title(t.invitedTitle), account, note(t.invitedText), note(t.invitedSigns), stacked(...choices));
}

/** Accepting makes nobody a guardian yet: the owner has to receive this, and to finish 48 hours later. */
function showAccepted(link: GuardianAcceptance, resume: Resume): void {
  const message = `${t.acceptMessage}\n${guardianLink(location.origin, link)}`;
  showAnswer([checkCodeBox(acceptanceCode(link), t.checkCodeFriend), note(t.acceptedText)], message, resume);
}

//
// The owner adds them
//

/** The kinds of key a friend's page gives, with how many values each has. Any other is not from there. */
const FRIEND_KEYS: [kind: string, name: string, length: number][] = [
  [OWNER_KINDS.STARK_SNIP12, 'Starknet', 2],
  [OWNER_KINDS.EIP191_SECP256K1, 'Ethereum', 4],
];

/** The friend's key as this page proposes it. The label is stored and compared, so it stays in English. */
function friendOf({ guardianKind: kind, pubkey }: GuardianAcceptance): GuardianCandidate | null {
  const known = FRIEND_KEYS.find(([of, , length]) => sameFelt(of, kind) && pubkey.length === length);
  return known ? { kind: known[0], pubkey, label: `${known[1]} wallet ${short(ownerKey(known[0], pubkey))}` } : null;
}

export async function showAcceptance(link: GuardianAcceptance, resume: Resume): Promise<void> {
  const account = accountNote(link.account);
  const refuse = (words: string, ...controls: Node[]) =>
    showRefusal(t.addFriendTitle, [account, refusal(words)], resume, ...controls);
  const friend = friendOf(link);
  if (!friend) return refuse(t.linkUnreadable);
  const login = await loadLogin();
  if (!login || !sameFelt(login.account.account, link.account)) return refuse(t.acceptanceElsewhere, copyThis(link));
  status(t.readingAccount);
  const record = login.account;
  const signing = signingFor(login.owner, record, (count) => void saveSignCount(count).catch(() => {}));
  // Removed from the account since: the sign-in page says so.
  if (!(await signing.isOwner())) return resume();
  const reader = new KamuiReader(provider, record.account);
  const read = async () => {
    const proposed = await loadGuardianCandidates();
    const [page, state] = await Promise.all([
      readAccount(reader, sameFelt(friend.kind, OWNER_KINDS.EIP191_SECP256K1)),
      readGuardians(reader, record.account, [...proposed.filter((one) => one.label !== friend.label), friend]),
    ]);
    return { proposed, page, state };
  };
  const { page, state } = await read();
  const shown = candidateLabel(friend.label);
  if (listed(state.guardians, friend)) return refuse(t.candidateAlreadyGuardian(shown));
  if (listed(page.owners, friend)) return refuse(t.candidateIsOwner(shown));
  if (state.pending.some((one) => one.kind === 'add' && one.label === friend.label))
    return refuse(t.friendAlreadyProposed);
  if (state.guardians.length >= MAX_GUARDIANS) return refuse(t.revertGuardiansFull);
  if (page.ethereumSupport === 'unavailable') return refuse(t.ethereumUnavailable);

  const add = button(
    t.addFriend,
    async () => {
      // Read again: the page may have been open for hours, and another tab may have proposed somebody.
      const now = await read();
      const candidates = await guardianCandidates(now.state, now.page.owners, now.proposed, saveGuardianCandidates);
      await candidates.remember(friend, () => status(t.proposingGuardian));
      const call = guardianCalls.proposeAdd(record.account, friend);
      await actionsFor(signing, record, reader).send([call], t.guardianProposed);
      leave();
      await resume();
    },
    true,
  );
  const { label, why } = tickFirst([add]);
  show(
    title(t.addFriendTitle),
    note(shown),
    checkCodeBox(acceptanceCode(link), t.checkCodeOwner),
    label,
    note(t.addFriendEffect),
    stacked(
      why,
      add,
      button(t.back, async () => {
        leave();
        await resume();
      }),
    ),
  );
}
