// What the pages of a guardian link share (guardian-page.ts): the link this tab was opened with, the
// answer to it, and the parts that are the same whoever opened it.
import { t } from './i18n';
import { copyText, hasShareMenu, shareText } from './share';
import { button, el, hold, show, stacked, status, title } from './ui';

export type Resume = () => Promise<void>;

/** The link this tab was opened with, and the guardian's own answer to it once it is signed. */
const LINK = 'kamui.keychain.guardian';
const ANSWER = 'kamui.keychain.guardian-answer';

/** Keeps the link for this tab and takes it out of the address bar, as a site's request is. */
export function takeGuardianLink(): void {
  const fragment = location.hash;
  // Another link opened in this tab changes only the fragment, which does not load the page again.
  window.addEventListener('hashchange', () => location.reload());
  history.replaceState(null, '', '/guardian');
  // A reload can come back with the same link: the answer to it, if signed, is still good.
  if (!fragment || fragment === sessionStorage.getItem(LINK)) return;
  sessionStorage.setItem(LINK, fragment);
  sessionStorage.removeItem(ANSWER);
}

/** Forgets the link and the answer to it. */
export function leave(): void {
  sessionStorage.removeItem(LINK);
  sessionStorage.removeItem(ANSWER);
  history.replaceState(null, '', '/');
}

export const keptLink = () => sessionStorage.getItem(LINK);
export const keptAnswer = () => sessionStorage.getItem(ANSWER);
export const keepAnswer = (link: string) => sessionStorage.setItem(ANSWER, link);

/** What is wrong with a link, and what can be done about it. */
export function showRefusal(heading: string, nodes: Node[], resume: Resume, ...controls: Node[]): void {
  const back = button(
    t.back,
    async () => {
      leave();
      await resume();
    },
    !controls.length,
  );
  show(title(heading), ...nodes, stacked(...controls, back));
}

/** The box to tick once both people compared the code. `choices` work only then, and `why` says so. */
export function tickFirst(choices: HTMLButtonElement[]): { label: HTMLElement; why: HTMLElement } {
  const tick = el('input');
  tick.type = 'checkbox';
  tick.autocomplete = 'off';
  const label = el('label', '', 'tick');
  label.append(tick, el('span', t.spokeTick));
  const why = el('p', t.tickFirst, 'why');
  const check = () => {
    for (const choice of choices) hold(choice, !tick.checked);
    why.hidden = tick.checked;
  };
  tick.addEventListener('change', check);
  check();
  return { label, why };
}

/** An answer that is worth nothing until the other person has it, with what they should know. */
export function showAnswer(notes: Node[], message: string, resume: Resume): void {
  const said = el('div', '', 'done');
  said.setAttribute('role', 'status');
  said.hidden = true;
  const copy = button(
    t.copyAnswer,
    async (): Promise<false> => {
      await copyText(message);
      status(t.answerCopied);
      copy.after(back);
      return false;
    },
    !hasShareMenu(),
  );
  const send = button(
    t.sendAnswer,
    async (): Promise<false> => {
      const what = await shareText(message);
      if (what === 'copied') status(t.answerCopied);
      if (what === 'shared') {
        said.replaceChildren(el('p', t.answerShared));
        said.hidden = false;
        send.textContent = t.sendAnswerAgain;
      }
      if (what !== 'closed') copy.after(back);
      return false;
    },
    true,
  );
  // Leaving forgets the answer, so there is no way to before it was passed on.
  const back = button(t.back, async () => {
    leave();
    await resume();
  });
  show(title(t.answerTitle), ...notes, said, stacked(...(hasShareMenu() ? [send] : []), copy));
}
