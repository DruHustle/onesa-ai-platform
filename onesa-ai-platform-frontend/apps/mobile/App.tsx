import { useEffect, useRef, useState, type ReactNode } from 'react';
import { ActivityIndicator, Alert, BackHandler, KeyboardAvoidingView, Platform, ScrollView, StatusBar, Text, useColorScheme, View } from 'react-native';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import { fetch } from 'expo/fetch';
import * as WebBrowser from 'expo-web-browser';
import { clearSession, restoreSession, sessionEnded, signIn } from './src/auth';
import { ApiError, Client, unavailable, type Fetch } from './src/client';
import { usedUp, type GuestFailure, type Turn } from '../../packages/api-client/guest-chat';
import { GuestChat } from './src/guest';
import { guestSchema, ORIGIN, userSchema, type Credential, type User } from './src/protocol';
import { Agents, Chat, Knowledge, Travel } from './src/screens';
import { AccountAvatar, Busy, Button, Copy, Divider, failure, Heading, layout, Notice, Row, Theme } from './src/ui';
import { Action, Bar, Composer, Welcome, type CloseMenu } from './src/chat-ui';
import BrandLockup from './src/BrandLockup';
import { DELETE_ACCOUNT, PRIVACY, SECURITY } from './src/links';
import { t } from './src/locale';
import Opening, { OpeningButton, OpeningLink } from './src/Opening';
import { opening, palettes } from './src/palettes';
import { registerWithOnesa } from './src/registration';

type Tab = 'Chat' | 'Knowledge' | 'Agents' | 'Travel';
const tabName = (tab: Tab) => ({ Chat: t('Chat', 'Chat'), Knowledge: t('Knowledge', 'Wissen'), Agents: t('Agents', 'Agenten'), Travel: t('Travel', 'Reisen') })[tab];

function Workspace({ client, user, active, logout, browse, initialDraft }: {
  client: Client; user: User; active: boolean; logout: () => void; browse: (url: string) => void; initialDraft: string;
}) {
  const [tab, setTab] = useState<Tab>('Chat');
  const tools = { Knowledge, Agents, Travel };
  // Android's back button returns to the conversation before it leaves the app.
  useEffect(() => {
    if (!active || tab === 'Chat') return;
    const back = BackHandler.addEventListener('hardwareBackPress', () => { setTab('Chat'); return true; });
    return () => back.remove();
  }, [active, tab]);
  function menu(close: CloseMenu, conversations?: ReactNode) {
    const link = (url: string) => () => close(() => browse(url));
    return <>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 14, paddingBottom: 4 }}>
        <AccountAvatar name={user.display_name || user.email} />
        <View style={{ flex: 1 }}><Copy strong>{user.display_name || user.email}</Copy>
          {!!user.display_name && <Copy muted small>{user.email}</Copy>}</View>
      </View>
      <View style={{ gap: 2 }}>
        {(['Chat', 'Knowledge', 'Agents', 'Travel'] as const).map(name =>
          <Row key={name} selected={tab === name} disabled={!active}
            onPress={() => { close(); setTab(name); }}>{tabName(name)}</Row>)}
      </View>
      {conversations}
      <Divider />
      <View style={{ gap: 2 }}>
        <Row link onPress={link(SECURITY)}>{t('Account and security', 'Konto und Sicherheit')}</Row>
        <Row link onPress={link(ORIGIN)}>{t('Open web workspace', 'Web-Arbeitsbereich öffnen')}</Row>
        <Row link onPress={link(PRIVACY)}>{t('Privacy', 'Datenschutz')}</Row>
        <Row link onPress={link(DELETE_ACCOUNT)}>{t('Delete account', 'Konto löschen')}</Row>
        <Row danger disabled={!active} onPress={() => {
          close();
          Alert.alert(t('Sign out of this app?', 'Von dieser App abmelden?'), t('Unsaved drafts will be removed from this device. Your other Onesa sessions will remain signed in.', 'Nicht gespeicherte Entwürfe werden von diesem Gerät entfernt. Ihre anderen Onesa-Sitzungen bleiben angemeldet.'),
            [{ text: t('Cancel', 'Abbrechen'), style: 'cancel' }, { text: t('Sign out', 'Abmelden'), style: 'destructive', onPress: logout }]);
        }}>{t('Sign out', 'Abmelden')}</Row>
      </View>
    </>;
  }
  return <View style={layout.page}>
    <View style={{ flex: 1, display: tab === 'Chat' ? 'flex' : 'none' }}
      accessibilityElementsHidden={tab !== 'Chat'} importantForAccessibility={tab === 'Chat' ? 'auto' : 'no-hide-descendants'}>
      <Chat client={client} active={active && tab === 'Chat'} menu={menu} initialDraft={initialDraft} />
    </View>
    {tab !== 'Chat' && <Bar title={tabName(tab)} menu={menu} visible={active}>
      <Action label={t('Return to chat', 'Zurück zum Chat')} onPress={() => setTab('Chat')}>Chat</Action>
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
  // starting: the saved session is still being checked. drafting: writing before signing in.
  // guest: the service answers without an account. Then the chat itself is the first screen.
  const [guest, setGuest] = useState<{ limit: GuestFailure | null } | null>(null), [guestTurns, setGuestTurns] = useState<Turn[]>([]), [guestKey, setGuestKey] = useState(0);
  const [starting, setStarting] = useState(true), [drafting, setDrafting] = useState(false);
  const locked = useRef(false), client = useRef<Client | null>(null), mounted = useRef(true);
  if (!client.current) client.current = new Client(fetch as Fetch, () => {
    client.current?.setCredential(null); setCredential(null);
    void clearSession().catch(() => setError(t('Device session storage could not be cleared. Close the app and try again.', 'Der Sitzungsspeicher auf dem Gerät konnte nicht geleert werden. Schließen Sie die App und versuchen Sie es erneut.')));
  });
  const api = client.current;
  useEffect(() => { mounted.current = true; void (async () => {
    try { const saved = await restoreSession(); if (saved && mounted.current) { api.setCredential(saved); const user = await api.json(userSchema, '/auth/me'); if (user.id !== saved.user.id) throw new Error(t('The stored account did not match the service. Sign in again.', 'Das gespeicherte Konto passt nicht zum Dienst. Bitte melden Sie sich erneut an.')); if (mounted.current) { setOwner(user); setCredential(saved); return; } }
      if (sessionEnded() && mounted.current) setError(t('Your session has ended. Sign in to see your chats.', 'Ihre Sitzung ist abgelaufen. Melden Sie sich an, um Ihre Chats zu sehen.'));
      await offerGuestChat(); }
    catch (e) {
      api.setCredential(null);
      // Without a connection, or while the service is unavailable, the saved sign-in stays for the next start.
      if (!unavailable(e)) await clearSession().catch(() => {});
      if (mounted.current) setError(failure(e));
      await offerGuestChat();
    }
    finally { if (mounted.current) { setBusy(false); setStarting(false); } }
  })(); return () => { mounted.current = false; api.setCredential(null); }; }, [api]);
  // An answer that arrives after its chat was replaced, or after signing in, changes nothing.
  const chat = useRef(0);
  function newGuestChat() {
    chat.current += 1;
    setGuestKey(chat.current); setGuestTurns([]); setGuestDraft(''); setError('');
  }
  // The newly mounted workspace has copied the draft. Never carry it into a later account.
  useEffect(() => { if (credential) { newGuestChat(); setDrafting(false); } }, [credential]);
  /** Without an answer within a few seconds the opening screen appears as before. A later answer, as on a slow network, still opens the chat to a draft and offers it on the opening screen. */
  async function offerGuestChat() {
    let late = false, timer: ReturnType<typeof setTimeout> | undefined;
    const answer = api.json(guestSchema, '/guest').then(({ enabled, state, reason }) => {
      if (!enabled || !mounted.current) return;
      setGuest({ limit: state === 'used_up' ? usedUp(reason) : null });
      if (!late) setDrafting(true);
    }).catch(() => { /* Signing in is still offered. */ });
    await Promise.race([answer, new Promise<void>(done => { timer = setTimeout(() => { late = true; done(); }, 5000); })]);
    clearTimeout(timer);
  }
  const composing = drafting && !owner && !credential;
  useEffect(() => {
    if (!composing || guest) return;
    const back = BackHandler.addEventListener('hardwareBackPress', () => { setDrafting(false); return true; });
    return () => back.remove();
  }, [composing, guest]);
  // With the open chat as first screen, the sign-in options are one step behind it.
  const choosing = !!guest && !starting && !drafting && !owner && !credential;
  useEffect(() => {
    if (!choosing) return;
    const back = BackHandler.addEventListener('hardwareBackPress', () => { setError(''); setDrafting(true); return true; });
    return () => back.remove();
  }, [choosing]);
  async function connect() {
    if (locked.current) return; locked.current = true; setBusy(true); setError('');
    try { const saved = await signIn(api); if (saved && mounted.current) { api.setCredential(saved); const user = await api.json(userSchema, '/auth/me'); if (user.id !== saved.user.id) throw new Error(t('The signed-in account could not be verified.', 'Das angemeldete Konto konnte nicht bestätigt werden.')); setOwner(user); setCredential(saved); } }
    catch (e) { api.setCredential(null); setCredential(null); if (!unavailable(e)) await clearSession().catch(() => {}); setError(failure(e)); }
    finally { locked.current = false; if (mounted.current) setBusy(false); }
  }
  async function disconnect() {
    if (locked.current) return; locked.current = true; setBusy(true); setError('');
    try { await api.request('/auth/native/logout', 'POST'); }
    // A session that has already ended needs no revocation.
    catch (e) { if (!(e instanceof ApiError && e.status === 401)) setError(t('The app is locked. The service could not confirm revocation; use account session controls before returning a lost device.', 'Die App ist gesperrt. Der Dienst konnte den Widerruf nicht bestätigen. Beenden Sie die Sitzung in Ihren Kontoeinstellungen, bevor Sie das Gerät weitergeben.')); }
    finally { api.setCredential(null); setCredential(null); setOwner(null); await clearSession().catch(() => setError(t('Device session storage could not be cleared. Close the app and try again.', 'Der Sitzungsspeicher auf dem Gerät konnte nicht geleert werden. Schließen Sie die App und versuchen Sie es erneut.'))); locked.current = false; setBusy(false); void offerGuestChat(); }
  }
  async function register(audience: 'user' | 'admin') {
    if (locked.current) return; locked.current = true; setBusy(true); setError('');
    let registered = false;
    try { registered = await registerWithOnesa(WebBrowser.openAuthSessionAsync, Platform.OS, audience); }
    catch (e) { setError(failure(e)); }
    finally { locked.current = false; if (mounted.current) setBusy(false); }
    if (registered && mounted.current) await connect();
  }
  function browse(url: string) {
    void WebBrowser.openBrowserAsync(url).catch(() => setError(t('The browser could not be opened.', 'Der Browser konnte nicht geöffnet werden.')));
  }
  if (starting) return <View style={[layout.page, { backgroundColor: opening.ink, alignItems: 'center', justifyContent: 'center', padding: 24, gap: 22 }]}>
    <StatusBar barStyle="light-content" />
    <BrandLockup color={opening.text} soft={opening.accent} size={34} />
    <ActivityIndicator color={opening.accent} />
    <Text accessibilityLiveRegion="polite" style={[layout.text, { color: opening.soft, textAlign: 'center' }]}>{t('Opening Onesa AI…', 'Onesa AI wird geöffnet…')}</Text>
  </View>;
  if (!credential && !owner && !composing) return <Opening art={require('./assets/opening.jpg')} theme={opening}
    lockup={<BrandLockup color={opening.text} soft={opening.accent} size={30} />}
    title={t('Bring your biggest questions.', 'Her mit den großen Fragen.')}
    lead={t('Think, write and plan in one private workspace.', 'Denken, schreiben und planen: in einem geschützten Arbeitsbereich.')}
    note={t('AI can make mistakes. Check important information.', 'KI kann Fehler machen. Prüfen Sie wichtige Informationen.')}
    links={<>
      <OpeningLink role="button" theme={opening} disabled={busy} onPress={() => { setError(''); setDrafting(true); if (!guest) void offerGuestChat(); }}>{guest ? t('Chat without signing in', 'Ohne Anmeldung chatten') : t('Write a question first', 'Zuerst eine Frage schreiben')}</OpeningLink>
      <OpeningLink theme={opening} disabled={busy} onPress={() => void register('admin')}>{t('Request administrator access', 'Administratorzugang beantragen')}</OpeningLink>
      <OpeningLink theme={opening} onPress={() => browse(SECURITY)}>{t('Recover account', 'Konto wiederherstellen')}</OpeningLink>
      <OpeningLink theme={opening} onPress={() => browse(DELETE_ACCOUNT)}>{t('Delete account', 'Konto löschen')}</OpeningLink>
      <OpeningLink theme={opening} onPress={() => browse(ORIGIN)}>{t('Open web workspace', 'Web-Arbeitsbereich öffnen')}</OpeningLink>
      <OpeningLink theme={opening} onPress={() => browse(PRIVACY)}>{t('Privacy', 'Datenschutz')}</OpeningLink>
    </>}>
    {!!error && <Text accessibilityRole="alert" accessibilityLiveRegion="polite" style={[layout.text, { color: opening.text }]}>{error}</Text>}
    <OpeningButton theme={opening} disabled={busy} busy={busy} onPress={() => void connect()}>{busy ? t('Contacting Onesa…', 'Verbindung zu Onesa…') : t('Sign in with Onesa', 'Mit Onesa anmelden')}</OpeningButton>
    <OpeningButton theme={opening} kind="secondary" disabled={busy} onPress={() => void register('user')}>{t('Create an Onesa account', 'Onesa-Konto erstellen')}</OpeningButton>
  </Opening>;
  return <Theme.Provider value={color}><SafeAreaView style={[layout.page, { backgroundColor: color.background }]}><StatusBar barStyle={dark ? 'light-content' : 'dark-content'} /><KeyboardAvoidingView style={layout.page} behavior="padding">
    <View style={{ flex: 1, width: '100%', maxWidth: 820, alignSelf: 'center' }}>
      {!credential && <>
        <Bar menu={close => <View style={{ gap: 2 }}>
          <Row disabled={busy} onPress={() => close(() => void connect())}>{t('Sign in with Onesa', 'Mit Onesa anmelden')}</Row>
          {!owner && guest && <Row disabled={busy} onPress={() => close(() => void register('user'))}>{t('Create an Onesa account', 'Onesa-Konto erstellen')}</Row>}
          {!owner && <Row disabled={busy} onPress={() => { close(); setDrafting(false); }}>{guest ? t('More ways to sign in', 'Weitere Anmeldewege') : t('Back to the start', 'Zurück zum Start')}</Row>}
          <Row link onPress={() => close(() => browse(ORIGIN))}>{t('Open web workspace', 'Web-Arbeitsbereich öffnen')}</Row>
          <Row link onPress={() => close(() => browse(SECURITY))}>{t('Recover account', 'Konto wiederherstellen')}</Row>
          <Row link onPress={() => close(() => browse(DELETE_ACCOUNT))}>{t('Delete account', 'Konto löschen')}</Row>
          <Row link onPress={() => close(() => browse(PRIVACY))}>{t('Privacy', 'Datenschutz')}</Row>
        </View>}>
          {!owner && !!guestTurns.length && <Action label={t('New chat', 'Neuer Chat')} disabled={busy} onPress={newGuestChat}>+</Action>}
          <Action label={t('Sign in with Onesa', 'Mit Onesa anmelden')} disabled={busy} onPress={() => void connect()}>{t('Sign in', 'Anmelden')}</Action>
        </Bar>
        {!owner && guest ? <GuestChat key={guestKey} client={api} disabled={busy} draft={guestDraft} change={text => { if (chat.current === guestKey) setGuestDraft(text); }}
          turns={guestTurns} setTurns={turns => { if (chat.current === guestKey) setGuestTurns(turns); }} limit={guest.limit}
          signIn={() => void connect()} error={error} clearError={() => setError('')} />
        : <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{ flexGrow: 1, padding: 18, justifyContent: 'center', gap: 16 }}>
          {owner ? <>
            <View style={{ gap: 6 }}><Heading>{t('Pick up where you left off.', 'Machen Sie dort weiter, wo Sie aufgehört haben.')}</Heading>
              <Copy muted>{t('Your session has ended. Sign in again to continue.', 'Ihre Sitzung ist beendet. Melden Sie sich erneut an, um fortzufahren.')}</Copy></View>
            <Button disabled={busy} busy={busy} onPress={() => void connect()}>{busy ? t('Contacting Onesa…', 'Verbindung zu Onesa…') : t('Sign in to resume', 'Anmelden und fortsetzen')}</Button>
          </> : busy ? <Busy label={t('Contacting Onesa…', 'Verbindung zu Onesa…')} /> : <Welcome choose={setGuestDraft} />}
          <Notice message={error} error />
        </ScrollView>}
        {!owner && !busy && !guest && <>
          {!!guestDraft.trim() && <View style={{ alignItems: 'center', paddingHorizontal: 18 }}><Copy muted small>{t('Sign in to continue. Your draft stays here.', 'Melden Sie sich an, um fortzufahren. Ihr Entwurf bleibt erhalten.')}</Copy></View>}
          <Composer guest value={guestDraft} change={setGuestDraft} submit={() => void connect()} disabled={busy} />
        </>}
      </>}
      {owner && <View style={{ flex: 1, display: credential ? 'flex' : 'none' }} accessibilityElementsHidden={!credential}
        importantForAccessibility={credential ? 'auto' : 'no-hide-descendants'}>
        <Workspace key={owner.id} client={api} user={owner} active={!!credential && !busy}
          initialDraft={guestDraft} browse={browse} logout={() => void disconnect()} />
      </View>}
    </View>
  </KeyboardAvoidingView></SafeAreaView></Theme.Provider>;
}
export default function App() { return <SafeAreaProvider><Application /></SafeAreaProvider>; }
