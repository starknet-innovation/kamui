import { renewedConnection, watchSession, type Connection, type SessionEnd } from '@starknetfoundation/kamui-sdk';
import type { ProviderInterface } from 'starknet';

export type SharedSessionWatch = {
  /** Switch to the approved connection returned by extendWithPopup. False after stop(). */
  adoptRenewal: (renewed: Connection) => boolean;
  stop: () => void;
};

// For apps sharing a connection through localStorage. onEnded disables session actions
// in this tab and can offer reconnect. It must leave the shared store alone.
// Pass the result of extendWithPopup to adoptRenewal. A tab gets no storage event for
// its own writes, and the approval may keep the same expiry while changing other terms.
export function watchSharedSession(
  initial: Connection,
  provider: ProviderInterface,
  onConnection: (connection: Connection) => void,
  onEnded: (end: SessionEnd) => void,
): SharedSessionWatch {
  let connection = initial;
  let stopWatching = () => {};
  let stopped = false;

  // watchSession can end synchronously (an expired session), before it returns its stop.
  function watch(current: Connection) {
    if (stopped || current !== connection) return;
    const stopCurrent = watchSession(current, provider, (end) => {
      // A renewal already in the store is not an end: carry on with it instead.
      if (!stopped && current === connection && !adoptStoredRenewal()) onEnded(end);
    });
    if (stopped || current !== connection) stopCurrent();
    else stopWatching = stopCurrent;
  }

  function adoptRenewal(renewed: Connection): boolean {
    if (stopped) return false;
    stopWatching();
    connection = renewed;
    onConnection(renewed);
    watch(renewed);
    return true;
  }

  function adoptStoredRenewal(): boolean {
    const renewed = renewedConnection(connection, localStorage);
    return renewed !== null && adoptRenewal(renewed);
  }

  watch(connection);

  function onStorage(event: StorageEvent) {
    if (event.storageArea === localStorage) adoptStoredRenewal();
  }

  window.addEventListener('storage', onStorage);
  adoptStoredRenewal();
  return {
    adoptRenewal,
    stop: () => {
      stopped = true;
      window.removeEventListener('storage', onStorage);
      stopWatching();
    },
  };
}
