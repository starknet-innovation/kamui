// What the app needs on its own domain: Kamui's pages and a sponsor route. Put it behind https.
import { kamuiAppPages } from '@starknetfoundation/kamui-expo/server';

const { IOS_APP_ID, ANDROID_PACKAGE, ANDROID_CERT_SHA256 } = process.env;

const pages = kamuiAppPages({
  keychainUrl: 'https://sepolia.kamui.page',
  appName: 'Kamui ping',
  ...(IOS_APP_ID ? { ios: { appId: IOS_APP_ID } } : {}),
  ...(ANDROID_PACKAGE && ANDROID_CERT_SHA256
    ? { android: { packageName: ANDROID_PACKAGE, sha256CertFingerprints: ANDROID_CERT_SHA256.split(',') } }
    : {}),
});

/** Decides who may spend your sponsorship budget. Denies everyone until you write it. */
async function isAllowed(_request: Request): Promise<boolean> {
  return false;
}

async function sponsor(request: Request): Promise<Response> {
  if (!(await isAllowed(request))) return Response.json({ error: 'FORBIDDEN' }, { status: 403 });
  const body = (await request.json().catch(() => null)) as { account?: unknown; calldata?: unknown } | null;
  if (typeof body?.account !== 'string' || !Array.isArray(body.calldata) || body.calldata.length > 600) {
    return Response.json({ error: 'BAD_REQUEST' }, { status: 400 });
  }
  const upstream = await fetch('https://sepolia.kamui.page/api/sponsor', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-kamui-app-key': process.env.KAMUI_APP_KEY ?? '',
      'x-kamui-sponsor-token': process.env.KAMUI_SPONSOR_TOKEN ?? '',
    },
    body: JSON.stringify({ account: body.account, calldata: body.calldata }),
    signal: AbortSignal.timeout(40_000),
  });
  // `retry-after` says how long a spent budget lasts: the SDK reads it into the error's `retryAfterMs`.
  const headers = new Headers({ 'content-type': 'application/json' });
  const retryAfter = upstream.headers.get('retry-after');
  if (retryAfter) headers.set('retry-after', retryAfter);
  return new Response(upstream.body, { status: upstream.status, headers });
}

const server = Bun.serve({
  port: Number(process.env.PORT ?? 8788),
  fetch(request) {
    const { pathname } = new URL(request.url);
    if (request.method === 'POST' && pathname === '/api/kamui/sponsor') return sponsor(request);
    return pages(request) ?? new Response('not found', { status: 404 });
  },
});
console.log(`listening on port ${server.port}`);
