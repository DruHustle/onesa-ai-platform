import { useEffect, useRef, useState } from 'react';
import { Alert, KeyboardAvoidingView, Platform, ScrollView, StatusBar, useColorScheme, View } from 'react-native';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import { fetch } from 'expo/fetch';
import * as WebBrowser from 'expo-web-browser';
import { clearSession, restoreSession, signIn } from './src/auth';
import { Client, type Fetch } from './src/client';
import { ORIGIN, userSchema, type Credential, type User } from './src/protocol';
import { Agents, Chat, Knowledge, Travel } from './src/screens';
import { AccountAvatar, Busy, Button, Copy, failure, layout, Notice, palettes, Theme } from './src/ui';

import { Action, Bar, Composer, Welcome } from './src/chat-ui';

type Tab = 'Chat' | 'Knowledge' | 'Agents' | 'Travel';

function Workspace({ client, user, active, logout, initialDraft }: {
  client: Client; user: User; active: boolean; logout: () => void; initialDraft: string;
}) {
  const [tab, setTab] = useState<Tab>('Chat');
  const tools = { Knowledge, Agents, Travel };
  function menu(close: () => void) {
    return <>
      <View style={layout.row}>
        <AccountAvatar name={user.display_name || user.email} />
        <View style={{ flex: 1 }}><Copy>{user.display_name || user.email}</Copy>
          {!!user.display_name && <Copy muted small>{user.email}</Copy>}</View>
      </View>
      {(['Chat', 'Knowledge', 'Agents', 'Travel'] as const).map(name =>
        <Button key={name} secondary selected={tab === name} disabled={!active}
          onPress={() => { close(); setTab(name); }}>{name}</Button>)}
      <Button secondary disabled={!active} onPress={() => {
        close();
        Alert.alert('Sign out of this app?', 'Unsaved drafts will be removed from this device. Your other Onesa sessions will remain signed in.',
          [{ text: 'Cancel', style: 'cancel' }, { text: 'Sign out', style: 'destructive', onPress: logout }]);
      }}>Sign out</Button>
    </>;
  }
  return <View style={layout.page}>
    <View style={{ flex: 1, display: tab === 'Chat' ? 'flex' : 'none' }}
      accessibilityElementsHidden={tab !== 'Chat'} importantForAccessibility={tab === 'Chat' ? 'auto' : 'no-hide-descendants'}>
      <Chat client={client} active={active && tab === 'Chat'} menu={menu} initialDraft={initialDraft} />
    </View>
    {tab !== 'Chat' && <Bar title={tab} menu={menu} visible={active}>
      <Action label="Return to chat" onPress={() => setTab('Chat')}>Chat</Action>
    </Bar>}
    {(['Knowledge', 'Agents', 'Travel'] as const).map(name => {
      const Tool = tools[name];
      return <ScrollView key={name} style={{ flex: 1, display: tab === name ? 'flex' : 'none' }}
        contentContainerStyle={layout.content} keyboardShouldPersistTaps="handled"
        accessibilityElementsHidden={tab !== name} importantForAccessibility={tab === name ? 'auto' : 'no-hide-descendants'}>
        <Tool client={client} active={active && tab === name} />
      </ScrollView>;
    })}
  </View>;
}

function Application() {
  const dark = useColorScheme() === 'dark', color = dark ? palettes.dark : palettes.light;
  const [credential, setCredential] = useState<Credential | null>(null), [owner, setOwner] = useState<User | null>(null), [busy, setBusy] = useState(true), [error, setError] = useState('');
  const [guestDraft, setGuestDraft] = useState('');
  const locked = useRef(false), client = useRef<Client | null>(null), mounted = useRef(true);
  if (!client.current) client.current = new Client(fetch as Fetch, () => {
    client.current?.setCredential(null); setCredential(null);
    void clearSession().catch(() => setError('Device session storage could not be cleared. Close the app and try again.'));
  });
  const api = client.current;
  useEffect(() => { mounted.current = true; void (async () => {
    try { const saved = await restoreSession(); if (saved && mounted.current) { api.setCredential(saved); const user = await api.json(userSchema, '/auth/me'); if (user.id !== saved.user.id) throw new Error('The stored account did not match the service. Sign in again.'); if (mounted.current) { setOwner(user); setCredential(saved); } } }
    catch (e) { api.setCredential(null); await clearSession().catch(() => {}); if (mounted.current) setError(failure(e)); }
    finally { if (mounted.current) setBusy(false); }
  })(); return () => { mounted.current = false; api.setCredential(null); }; }, [api]);
  // The newly mounted workspace has copied the draft. Never carry it into a later account.
  useEffect(() => { if (credential) setGuestDraft(''); }, [credential]);
  async function connect() {
    if (locked.current) return; locked.current = true; setBusy(true); setError('');
    try { const saved = await signIn(api); if (saved && mounted.current) { api.setCredential(saved); const user = await api.json(userSchema, '/auth/me'); if (user.id !== saved.user.id) throw new Error('The signed-in account could not be verified.'); setOwner(user); setCredential(saved); } }
    catch (e) { api.setCredential(null); setCredential(null); await clearSession().catch(() => {}); setError(failure(e)); }
    finally { locked.current = false; if (mounted.current) setBusy(false); }
  }
  async function disconnect() {
    if (locked.current) return; locked.current = true; setBusy(true); setError('');
    try { await api.request('/auth/native/logout', 'POST'); }
    catch { setError('The app is locked. The service could not confirm revocation; use account session controls before returning a lost device.'); }
    finally { api.setCredential(null); setCredential(null); setOwner(null); await clearSession().catch(() => setError('Device session storage could not be cleared. Close the app and try again.')); locked.current = false; setBusy(false); }
  }
  return <Theme.Provider value={color}><SafeAreaView style={[layout.page, { backgroundColor: color.background }]}><StatusBar barStyle={dark ? 'light-content' : 'dark-content'} /><KeyboardAvoidingView style={layout.page} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
    <View style={{ flex: 1, width: '100%', maxWidth: 820, alignSelf: 'center' }}>
      {!credential && <>
        <Bar title="Onesa AI" menu={close => <>
          <Button disabled={busy} onPress={() => { close(); void connect(); }}>Continue with Onesa</Button>
          <Button secondary onPress={() => { close(); void WebBrowser.openBrowserAsync(ORIGIN); }}>Open web workspace</Button>
        </>}>
          <Action label="Sign in with Onesa" disabled={busy} onPress={() => void connect()}>Sign in</Action>
        </Bar>
        <ScrollView contentContainerStyle={{ flexGrow: 1, paddingHorizontal: 18, justifyContent: 'center', gap: 10 }}>
          {busy ? <Busy label="Checking your session…" /> : owner
            ? <Button onPress={() => void connect()}>Sign in to resume</Button> : <Welcome />}
          <Notice message={error} error />
        </ScrollView>
        {!owner && !busy && <>
          {!!guestDraft.trim() && <View style={{ alignItems: 'center' }}><Copy muted small>Sign in to continue. Your draft stays here.</Copy></View>}
          <Composer guest value={guestDraft} change={setGuestDraft} submit={() => void connect()} disabled={busy} />
        </>}
      </>}
      {owner && <View style={{ flex: 1, display: credential ? 'flex' : 'none' }} accessibilityElementsHidden={!credential}
        importantForAccessibility={credential ? 'auto' : 'no-hide-descendants'}>
        <Workspace key={owner.id} client={api} user={owner} active={!!credential && !busy}
          initialDraft={guestDraft} logout={() => void disconnect()} />
      </View>}
    </View>
  </KeyboardAvoidingView></SafeAreaView></Theme.Provider>;
}
export default function App() { return <SafeAreaProvider><Application /></SafeAreaProvider>; }
