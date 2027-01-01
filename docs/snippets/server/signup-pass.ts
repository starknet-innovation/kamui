// Your server's sign-up pass route: POST /api/kamui/signup-pass, called by your page before it
// shows its sign-in button. It asks Kamui for a one-time pass with your app's credential and
// returns { pass }, or { pass: null } when there is none: the user can sign in either way.
//
// The credential lives only here. Never send it to the browser.
const KAMUI_PASS_URL = 'https://sepolia.kamui.page/api/apps/pass';
const APP_KEY = process.env.KAMUI_APP_KEY!; // public identifier Kamui gave your app
const SPONSOR_TOKEN = process.env.KAMUI_SPONSOR_TOKEN!; // private credential

/**
 * A pass spends your app's sign-up allowance, and a new user has no account with you yet. Decide
 * who gets one: a captcha, an invitation, a rate limit per IP. It denies everyone until you do.
 */
async function isAllowed(_request: Request): Promise<boolean> {
  return false;
}

export async function POST(request: Request): Promise<Response> {
  if (!(await isAllowed(request))) return Response.json({ pass: null });
  const answer = await fetch(KAMUI_PASS_URL, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-kamui-app-key': APP_KEY,
      'x-kamui-sponsor-token': SPONSOR_TOKEN,
    },
    body: '{}',
    signal: AbortSignal.timeout(5_000),
  }).catch(() => null);
  // { pass, expiresAt } on success, { error: CODE } otherwise.
  const body = answer?.ok ? ((await answer.json()) as { pass: string }) : null;
  return Response.json({ pass: body?.pass ?? null }, { headers: { 'cache-control': 'no-store' } });
}
