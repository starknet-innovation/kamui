// The waiting period for new devices, on the account page: off until an owner turns it on. Shown only
// where the account's class has it (version 2). The rules are in contracts/src/social/component.cairo.
import { MIN_LOGIN_DELAY_SECONDS, loginDelayNotice, setLoginDelayCall } from '../../sdk/src';
import { signInServices } from './context';
import type { HomeAccount } from './home-controller';
import { t } from './i18n';
import { durationWords, inWords } from './time';
import { ask, button, el, status } from './ui';

/** The periods the page offers, in days. The account takes any from one day to seven. */
const DAYS = [0, 1, 3, 7];

export function loginDelaySection({ record, actions, loginDelay }: HomeAccount, redraw: () => Promise<void>): Node[] {
  if (!loginDelay) return [];
  const { delay, next } = loginDelay;
  const nodes: Node[] = [
    el('h2', t.delayHeading),
    el('p', t.delayNote(signInServices()), 'note'),
    el('p', delay ? t.delayNow(durationWords(delay)) : t.delayNowNone),
  ];
  const send = async (seconds: number, done: string) => {
    status(t.delayChanging);
    await actions.send([setLoginDelayCall(record.account, seconds)], done);
    await redraw();
  };
  if (next) {
    const when = inWords(next.at);
    nodes.push(
      el('p', next.delay ? t.delayNext(durationWords(next.delay), when) : t.delayNextNone(when), 'warn'),
      // Asking for the period in force drops the request.
      button(t.delayDrop, () => send(delay, t.delayDropped)),
    );
    return nodes;
  }
  nodes.push(el('p', t.delayCost, 'note'));
  const notice = durationWords(loginDelayNotice(loginDelay));
  for (const seconds of DAYS.map((days) => days * MIN_LOGIN_DELAY_SECONDS)) {
    if (seconds === delay) continue;
    const period = durationWords(seconds);
    nodes.push(
      button(seconds ? t.delayChoice(period) : t.delayChoiceNone, async () => {
        const question = seconds ? t.delayQuestion(period, notice) : t.delayQuestionNone(notice);
        if (!(await ask(question, t.yesChangeIt))) return false;
        await send(seconds, t.delayRequested(notice));
      }),
    );
  }
  return nodes;
}
