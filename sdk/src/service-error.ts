const prefixes = { sponsor: 'sponsor', pepper: 'pepper service', recovery: 'recover API', registry: 'registry' };
type Service = keyof typeof prefixes;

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
      options.message ?? `${prefixes[service]}: ${code}${options.detail ? `: ${options.detail}` : ''}`,
      options.cause === undefined ? undefined : { cause: options.cause },
    );
    if (options.retryAfterMs !== undefined) this.retryAfterMs = options.retryAfterMs;
    if (options.detail !== undefined) this.detail = options.detail;
  }
}

/**
 * Thrown by `sponsor()`. `message` is `sponsor: <error>` with the backend's body `error` as is
 * (`sponsor: RATE_LIMITED`, `sponsor: REVERTED: Kamui: invalid session`), or `sponsor: <status>`
 * when the answer carried no code, so apps that matched on the text keep working. `name` is
 * always `KamuiSponsorError`.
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

// Keep the full service text for existing consumers while separating code and detail once.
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
  const message = `${prefixes[service]}: ${text ?? status}${advice}`;
  const retryAfterMs = parseRetryAfter(response.headers?.get('retry-after'));
  if (service === 'sponsor') {
    // Cross-origin answers can hide Retry-After. Use the sponsor route's own defaults.
    const fallback = code === 'RELAYER_BUSY' ? 1_000 : status === 429 || status === 503 ? 60_000 : undefined;
    return new KamuiSponsorError(code, status, { detail, message, retryAfterMs: retryAfterMs ?? fallback });
  }
  return new KamuiServiceError(service, code, status, { detail, message, retryAfterMs });
}
