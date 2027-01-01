// /guardian: a link from somebody else. A request is shown to the guardian who opens it, who
// compares a code with the person who asks and approves with their wallet; an approval is added
// to the request it answers, in the browser that made it. Neither needs a sign-in, and both leave the
// account signed in here, if there is one, alone. The links that add a guardian are in guardian-invite.ts.
import {
  GUARDIAN_MAX_APPROVAL_VALIDITY_SECONDS,
  KamuiReader,
  OWNER_KINDS,
  type GuardianApproval,
  type GuardianRecord,
} from '../../sdk/src';
import { isKnownClass } from './account-classes';
import { isolate, ltr } from './bidi';
import { provider } from './context';
import { showAcceptance, showInvited } from './guardian-invite';
import {
  checkCode,
  guardianLink,
  readGuardianLinks,
  type GuardianApprovalLink,
  type GuardianRequest,
} from './guardian-links';
import { addAnswers, chainOffset, openRecovery, requestDeadline } from './guardian-request';
import {
  keepAnswer,
  keptAnswer,
  keptLink,
  leave,
  showAnswer,
  showRefusal,
  tickFirst,
  type Resume,
} from './guardian-tab';
import { approveWithEthereum, approveWithStarknet } from './guardian-wallets';
import { t } from './i18n';
import { recoveryPages } from './recover-guardian';
import { copyText } from './share';
import { inWords, localTime } from './time';
import {
  button,
  checkCodeBox,
  el,
  errorNode,
  networkName,
  sameFelt,
  short,
  show,
  stacked,
  status,
  title,
  whileShown,
} from './ui';
import { loadPendingGuardianRecovery } from './vault';
import { ethereumProvider, starknetWallets } from './wallets';

/** Shows the page of the link this tab was opened with. */
export async function showGuardianLink(resume: Resume): Promise<void> {
  const fragment = keptLink();
  if (!fragment) {
    leave();
    return resume();
  }
  const link = readGuardianLinks(fragment)[0]!;
  const refuse = (words: string) => showRefusal(t.recoverWithGuardian, [errorNode(new Error(words))], resume);
  if (link.kind === 'unreadable') return refuse(t.linkUnreadable);
  if (link.kind === 'newer') return refuse(t.linkNewer);
  const chainId = await provider.getChainId();
  if (!sameFelt(link.chainId, chainId)) return refuse(t.linkOtherNetwork(networkName(link.chainId)));
  switch (link.kind) {
    case 'request':
      return showApprovalPage(link, resume);
    case 'approval':
      return takeAnswer(link, fragment, resume);
    case 'invitation':
      return showInvited(link, resume);
    case 'acceptance':
      return showAcceptance(link, resume);
  }
}

/** An approval belongs to the browser that asked. Anywhere else it is only passed on. */
async function takeAnswer(link: GuardianApprovalLink, fragment: string, resume: Resume): Promise<void> {
  const record = await loadPendingGuardianRecovery();
  if (!record || !sameFelt(record.account, link.account)) {
    const copy = button(
      t.copyAnswer,
      async (): Promise<false> => {
        await copyText(guardianLink(location.origin, link));
        status(t.linkCopied);
        return false;
      },
      true,
    );
    return showRefusal(t.recoverWithGuardian, [errorNode(new Error(t.answerElsewhere))], resume, copy);
  }
  leave();
  const pages = recoveryPages(resume);
  if (record.phase !== 'asking') return openRecovery(record, pages);
  try {
    if ((await addAnswers(record, fragment, pages)) !== false) return;
    await openRecovery(record, pages);
    status(t.answerKnown);
  } catch (error) {
    await openRecovery(record, pages);
    document.querySelector('#view > .title')?.after(errorNode(error));
  }
}

//
// The guardian's side
//

type Request = { link: GuardianRequest; recoveryHash: string; guardians: GuardianRecord[]; offset: number };
/** A request that can no longer be approved: said on the page, with nothing to press. */
class Unusable extends Error {}

const secondsNow = () => Math.floor(Date.now() / 1000);

/**
 * Reads what the guardian would approve from the account itself. Only the account, the key and
 * the time come from the link. The class comes first: any other contract could answer with the
 * hash of somebody else's account.
 */
async function readRequest(link: GuardianRequest): Promise<Request> {
  let classHash: string;
  try {
    classHash = await provider.getClassHashAt(link.account);
  } catch {
    throw new Unusable(t.noAccountAtAddress);
  }
  if (!isKnownClass(classHash)) throw new Unusable(t.accountOtherVersion);
  const reader = new KamuiReader(provider, link.account);
  const [offset, guardians, pending, recoveryHash] = await Promise.all([
    chainOffset(),
    reader.guardians(),
    reader.pendingGuardianRecovery(),
    reader.guardianRecoveryHash(OWNER_KINDS.STARK, [link.newKey], link.expiresAt),
  ]);
  if (pending.active) throw new Unusable(t.recoveryInFlight(inWords(pending.readyAt)));
  const now = secondsNow() + offset;
  if (now >= requestDeadline(link.expiresAt))
    throw new Unusable(t.requestExpired(localTime(requestDeadline(link.expiresAt))));
  // Longer than an approval can live is not a request this page makes.
  if (link.expiresAt > now + GUARDIAN_MAX_APPROVAL_VALIDITY_SECONDS) throw new Unusable(t.linkUnreadable);
  if (checkCode(recoveryHash) !== link.code) throw new Unusable(t.requestStale);
  return { link, recoveryHash, guardians, offset };
}

/** The approval is signed and is worth nothing until the other person has it. */
const showApproved = (link: GuardianRequest, answer: string, resume: Resume) =>
  showAnswer([el('p', t.answerCounts(localTime(link.expiresAt)), 'note')], `${t.answerMessage}\n${answer}`, resume);

async function showApprovalPage(link: GuardianRequest, resume: Resume): Promise<void> {
  const answer = keptAnswer();
  if (answer) return showApproved(link, answer, resume);
  status(t.readingTheAccount);
  const account = el('p', t.accountShort(ltr(short(link.account))), 'note');
  let request: Request;
  try {
    request = await readRequest(link);
  } catch (error) {
    const again = error instanceof Unusable ? [] : [button(t.checkAgain, () => showApprovalPage(link, resume), true)];
    return showRefusal(t.approveTitle, [account, errorNode(error)], resume, ...again);
  }
  const [wallets, ethereum] = [await starknetWallets(), ethereumProvider()];
  if (!wallets.length && !ethereum) {
    const copy = button(
      t.copyLink,
      async (): Promise<false> => {
        await copyText(guardianLink(location.origin, link));
        status(t.linkCopied);
        return false;
      },
      true,
    );
    return showRefusal(t.approveTitle, [account, errorNode(new Error(t.noWalletForLink))], resume, copy);
  }

  const approve = (words: string, sign: (request: Request) => Promise<GuardianApproval>) =>
    button(
      words,
      async () => {
        // The page may have been open for hours.
        let current: Request;
        try {
          current = await readRequest(link);
        } catch (error) {
          if (!(error instanceof Unusable)) throw error;
          return showApprovalPage(link, resume);
        }
        status(t.approveInWallet);
        const approval = await sign(current);
        const text = guardianLink(location.origin, {
          kind: 'approval',
          chainId: link.chainId,
          account: link.account,
          code: link.code,
          ...approval,
        });
        keepAnswer(text);
        showApproved(link, text, resume);
      },
      true,
    );
  const asked = (current: Request) => ({ ...current, account: link.account, chainId: link.chainId });
  const choices = wallets.map((wallet) =>
    approve(t.approveWith(isolate(wallet.name)), (current) => approveWithStarknet(wallet, asked(current))),
  );
  if (ethereum) choices.push(approve(t.approveWithEthereum, (current) => approveWithEthereum(asked(current))));
  // One main button; the other wallets are second choices.
  for (const choice of choices.slice(1)) choice.classList.remove('primary');
  const { label, why } = tickFirst(choices);
  show(
    title(t.approveTitle),
    account,
    el('p', t.approveWarning, 'warn'),
    checkCodeBox(checkCode(request.recoveryHash), t.checkCodeGuardian),
    label,
    el('p', t.approveEffect, 'note'),
    stacked(why, ...choices),
  );
  whileShown(label, () => {
    if (secondsNow() + request.offset >= requestDeadline(link.expiresAt)) return showApprovalPage(link, resume);
  });
}
