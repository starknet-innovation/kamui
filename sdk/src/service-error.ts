const prefixes = { sponsor: 'sponsor', pepper: 'pepper service', recovery: 'recover API', registry: 'registry' };
type Service = keyof typeof prefixes;

/** The shape of every code the Kamui services answer (`RATE_LIMITED`, `REVERTED`, `WALLET_OUTSIDE_WINDOW`). */
const CODE_SHAPE = /^[A-Z][A-Z0-9_]{0,63}$/;
/** The most of a service's free text that goes into an error message. */
export const MAX_SERVICE_DETAIL_LENGTH = 120;

/**
 * Free text from a service, made safe for an error message a wallet may show: control
 * characters removed, whitespace collapsed, cut at `MAX_SERVICE_DETAIL_LENGTH` with a marker.
 * The sponsor route is the app's own, so what it says is not the SDK's or Kamui's to vouch for.
 */
export function safeServiceText(text: string, max = MAX_SERVICE_DETAIL_LENGTH): string {
  const clean = text
    .replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return clean.length > max ? `${clean.slice(0, max).trimEnd()} [truncated]` : clean;
}

type ServiceErrorOptions = {
  retryAfterMs?: number;
  detail?: string;
  message?: string;
  cause?: unknown;
};

/** A service refusal or a failure reported by an SDK service client. */
export class KamuiServiceError extends Error {
  override readonly name: string = 'KamuiServiceError';
  /** Delay from Retry-After, when exposed. Sponsorship also provides backend defaults. */
  readonly retryAfterMs?: number;
  /** Text after the first colon of a refusal, or the fetch failure's text for sponsor NETWORK errors. */
  readonly detail?: string;

  constructor(
    readonly service: Service,
    /** Service code before the first colon, or an SDK code when the answer carried none. */
    readonly code: string,
    /** HTTP status, the reported status of a failed recovery job, or zero without a response. */
    readonly status: number,
    options: ServiceErrorOptions = {},
  ) {
    super(
      options.message ?? `${prefixes[service]}: ${code}${options.detail ? `: ${safeServiceText(options.detail)}` : ''}`,
      options.cause === undefined ? undefined : { cause: options.cause },
    );
    if (options.retryAfterMs !== undefined) this.retryAfterMs = options.retryAfterMs;
    if (options.detail !== undefined) this.detail = options.detail;
  }
}

/**
 * Thrown by `sponsor()`. `message` is `sponsor: <code>` or `sponsor: <code>: <detail>` with the
 * backend's code and the text after it (`sponsor: RATE_LIMITED`, `sponsor: REVERTED: Kamui:
 * invalid session`), or `sponsor: <status>` when the answer carried no code, so apps that matched
 * on the text keep working. The detail in the message is cleaned and cut (`safeServiceText`);
 * `code` and `detail` hold what the service sent. `name` is always `KamuiSponsorError`.
 */
export class KamuiSponsorError extends KamuiServiceError {
  override readonly name = 'KamuiSponsorError';

  constructor(code: string, status: number, options: ServiceErrorOptions = {}) {
    super('sponsor', code, status, options);
  }
}

/** The `retry-after` header as milliseconds: seconds, or an HTTP date. `undefined` when absent or unreadable. */
export function parseRetryAfter(header: string | null | undefined, now = Date.now()): number | undefined {
  if (!header) return undefined;
  const value = header.trim();
  if (/^\d+$/.test(value)) return Number(value) * 1000;
  const date = Date.parse(value);
  return Number.isNaN(date) ? undefined : Math.max(0, date - now);
}

/**
 * The error for a service's refusal: the code before the first colon of its `error` text and
 * the detail after it, as sent, with the HTTP status. The message repeats the code only when it
 * has the shape of one (`CODE_SHAPE`) and the detail only after `safeServiceText`: a route is
 * the app's own, so its text is not interpolated as is into what a wallet may show the user. An
 * answer whose `error` is not a code reads as `<service>: <status>`.
 */
export function serviceRefusal(
  service: Service,
  response: Response,
  error: unknown,
  status = response.status,
  advice = '',
) {
  const text = typeof error === 'string' ? error : undefined;
  const colon = text?.indexOf(':') ?? -1;
  const code = text === undefined ? 'HTTP_ERROR' : colon < 0 ? text : text.slice(0, colon);
  const detail = colon < 0 ? undefined : text!.slice(colon + 1).trim();
  const shown =
    text !== undefined && CODE_SHAPE.test(code)
      ? `${code}${detail ? `: ${safeServiceText(detail)}` : ''}`
      : String(status);
  const message = `${prefixes[service]}: ${shown}${advice}`;
  const retryAfterMs = parseRetryAfter(response.headers?.get('retry-after'));
  if (service === 'sponsor') {
    // Cross-origin answers can hide Retry-After. Use the sponsor route's own defaults.
    const fallback = code === 'RELAYER_BUSY' ? 1_000 : status === 429 || status === 503 ? 60_000 : undefined;
    return new KamuiSponsorError(code, status, { detail, message, retryAfterMs: retryAfterMs ?? fallback });
  }
  return new KamuiServiceError(service, code, status, { detail, message, retryAfterMs });
}
