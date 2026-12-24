export type KamuiExpoErrorCode =
  /** The user closed the browser before the keychain answered. */
  | 'CLOSED'
  /** No answer in time. */
  | 'TIMEOUT'
  /** The caller's `signal` was aborted. */
  | 'ABORTED'
  /** iOS before 17.4 cannot return to an app through an https address. */
  | 'UNSUPPORTED_OS'
  /**
   * The browser could not be opened. On Android this includes a browser that could not verify the
   * app against the domain's assetlinks.json. `cause` has the native error.
   */
  | 'BROWSER_FAILED'
  /** The options are wrong, for example a `domain` with a path. */
  | 'BAD_OPTIONS';

export class KamuiExpoError extends Error {
  override readonly name = 'KamuiExpoError';

  constructor(
    readonly code: KamuiExpoErrorCode,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
  }
}
