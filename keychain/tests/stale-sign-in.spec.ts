// The account refuses a login token issued before its last sign-in or recovery, for example when
// two devices sign in at nearly the same time. The page asks for a new sign-in, and does not blame
// the device's memory.
import { expect, test } from '@playwright/test';
import { installFakes, KEYCHAIN, newWorld, signingIn } from './fakes';
import { PROVER_PATH } from './prover-fake';

// The text a Worker gives on Sepolia when the account refuses the token, shortened.
const STALE = `Public virtual invocation reverted: Transaction execution has failed:
Error in contract (contract address: 0x1, class hash: 0x2, selector: 0x3):
0x5354414c455f494154 ('STALE_IAT').
private-witness-marker`;
for (const [language, tag, button, sentences] of [
  [
    'English',
    'en-US',
    'Continue with Google',
    ['Your account changed after you started this sign-in', 'Sign in again.'],
  ],
  [
    'Spanish',
    'es-MX',
    'Continuar con Google',
    ['Tu cuenta cambió después de que empezaste', 'Inicia sesión otra vez.'],
  ],
  ['Arabic', 'ar', 'المتابعة عبر Google', ['تغيّر حسابك بعد أن بدأت تسجيل الدخول هذا', 'سجّل الدخول مرة أخرى.']],
] as const) {
  test(`a sign-in older than the account's last one asks for a new one, in ${language}`, async ({ page, context }) => {
    const made = newWorld();
    await installFakes(context, made);
    await context.addInitScript((language) => {
      Object.defineProperty(Navigator.prototype, 'languages', { get: () => [language], configurable: true });
    }, tag);
    await context.route(`${KEYCHAIN}${PROVER_PATH}public-run-controller.mjs`, (route) =>
      route.fulfill({
        contentType: 'text/javascript',
        body: `export class PublicRunController { constructor(h){this.h=h} start(){this.h.onStatus(${JSON.stringify({ kind: 'error', error: STALE })})} cancel(){} }`,
      }),
    );
    await page.goto('/');
    await page.getByRole('button', { name: button }).click();
    for (const sentence of sentences) await expect(page.getByRole('alert')).toContainText(sentence, signingIn);
    await expect(page.getByRole('alert')).not.toContainText(/memor|ذاكر/);
    await expect(page.locator('body')).not.toContainText('private-witness-marker');
    expect(made.recoverRequests).toHaveLength(0);
  });
}
