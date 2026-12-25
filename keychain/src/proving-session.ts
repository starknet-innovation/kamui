// What a sign-in keeps while this browser makes its proof, on a release that also runs on phones:
// the screen stays on, and a mark says that the proof was running. A phone that runs short of
// memory closes the whole page, with no error and no event. The mark is then still there when the
// page comes back, and the sign-in page can say what happened. It holds nothing about the sign-in.

const MARK = 'kamui.keychain.proving';
/** Longer than the next page takes to answer. */
const STAYING_MS = 10_000;

type LockSentinel = { release(): Promise<void> };
type WakeLock = { request(type: 'screen'): Promise<LockSentinel> };

/** Marks the proof as running and keeps the screen on. Returns how to end both. */
export function beginProving(): () => void {
  let over = false;
  let lock: LockSentinel | undefined;
  const wakeLock = (navigator as unknown as { wakeLock?: WakeLock }).wakeLock;
  // Best effort: a phone on low battery refuses it.
  const keepScreenOn = async () => {
    if (over || document.visibilityState !== 'visible') return;
    const taken = await wakeLock?.request('screen').catch(() => undefined);
    if (over) await taken?.release().catch(() => {});
    else lock = taken ?? lock;
  };
  // Firefox gives the next page a copy of the storage taken before `pagehide`, as it leaves the page
  // that has Cross-Origin-Opener-Policy. So the mark goes when the user starts to leave, and comes
  // back if the page stays, because the user cancelled that.
  let staying: ReturnType<typeof setTimeout> | undefined;
  const leaving = () => {
    sessionStorage.removeItem(MARK);
    clearTimeout(staying);
    staying = setTimeout(() => sessionStorage.setItem(MARK, '1'), STAYING_MS);
  };
  const end = () => {
    if (over) return;
    over = true;
    sessionStorage.removeItem(MARK);
    document.removeEventListener('visibilitychange', keepScreenOn);
    removeEventListener('pagehide', end);
    removeEventListener('beforeunload', leaving);
    clearTimeout(staying);
    void lock?.release().catch(() => {});
  };
  sessionStorage.setItem(MARK, '1');
  // The browser drops the lock whenever the page is hidden.
  document.addEventListener('visibilitychange', keepScreenOn);
  // Leaving or reloading the page is the user's doing, not a page that died.
  addEventListener('pagehide', end);
  addEventListener('beforeunload', leaving);
  void keepScreenOn();
  return end;
}

/**
 * Whether the page died while it was proving, told once. Ask only with the sign-in lock held: a tab
 * opened from the one that proves, or a duplicate of it, starts with a copy of the mark.
 */
export function diedWhileProving(): boolean {
  const died = sessionStorage.getItem(MARK) !== null;
  sessionStorage.removeItem(MARK);
  return died;
}
