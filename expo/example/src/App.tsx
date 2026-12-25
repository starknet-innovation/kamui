import type { Connection } from '@starknetfoundation/kamui-sdk';
import { useEffect, useState } from 'react';
import { Button, StyleSheet, Text, View } from 'react-native';
import { PING, wallet } from './kamui';

export function App() {
  const [connection, setConnection] = useState<Connection | null>(null);
  const [status, setStatus] = useState('Checking for a session…');
  const [busy, setBusy] = useState(true);

  // One action at a time, with its outcome or its error as the status line.
  const run = (action: () => Promise<string>) => {
    setBusy(true);
    action()
      .catch((error: Error) => error.message)
      .then(setStatus)
      .finally(() => {
        setConnection(wallet.connection);
        setBusy(false);
      });
  };

  // Android: the user can minimise the keychain, which ends connect(), and approve afterwards.
  useEffect(() => {
    const refresh = () => setConnection(wallet.connection);
    wallet.on('accountsChanged', refresh);
    return () => wallet.off('accountsChanged', refresh);
  }, []);

  useEffect(() => {
    run(async () => {
      const found = await wallet.resume();
      return found ? 'Welcome back.' : (wallet.error ?? 'Not connected.');
    });
  }, []);

  const connect = async () => {
    await wallet.connect();
    return 'Connected.';
  };
  const ping = async () => {
    const { transaction_hash } = await wallet.execute({ contractAddress: PING, entrypoint: 'ping', calldata: [] });
    return `Sent ${transaction_hash}`;
  };
  const disconnect = async () => {
    wallet.disconnect();
    return 'Disconnected.';
  };

  return (
    <View style={styles.screen}>
      <Text style={styles.title}>Kamui ping</Text>
      {connection ? (
        <>
          <Text selectable>{connection.account}</Text>
          <Button title="Ping" disabled={busy} onPress={() => run(ping)} />
          <Button title="Disconnect" disabled={busy} onPress={() => run(disconnect)} />
        </>
      ) : (
        <>
          <Text>
            You need a Kamui account with a passkey on this phone. Create the account and add the passkey on a computer
            first.
          </Text>
          <Button title="Connect with Kamui" disabled={busy} onPress={() => run(connect)} />
        </>
      )}
      <Text selectable>{status}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, justifyContent: 'center', gap: 16, margin: 24 },
  title: { fontSize: 24 },
});
