// Shared by the api handlers: an error that carries its HTTP status.
// Kamui: upstream's in-process `allow` limiter lived here; it is now the `Limiter` interface in limiter.ts.

/** Thrown by a handler to answer with `status` and `{ error: message }`. */
export class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
    /** For a 429 or 503: the `retry-after` to send, in seconds. The route wrapper's default is 60. */
    public retryAfterSeconds?: number,
  ) {
    super(message);
  }
}
