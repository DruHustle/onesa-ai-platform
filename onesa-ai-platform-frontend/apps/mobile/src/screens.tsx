import { useEffect, useRef, useState, type ComponentRef, type ReactNode } from 'react';
import { Alert, ScrollView, View } from 'react-native';
import * as Crypto from 'expo-crypto';
import { z } from 'zod';
import { answeredSince, askedAgain, continueRequest, isShortened } from '../../../packages/api-client/saved-answer';
import { chatEvents } from '../../../packages/api-client/sse';
import { Client } from './client.ts';
import { german, t } from './locale.ts';
import { amount, answerFailure, days, fileType, refreshFirst, runStatus, runStep, searchMethod, toolName } from './present.ts';
import { agentRunsSchema, conversationListSchema, conversationSchema, detailSchema, documentsSchema, KNOWLEDGE_DOCUMENTS, KNOWLEDGE_SEARCH, messageText, modelsSchema, searchSchema, toolsSchema, tripSchema, tripsSchema, type Conversation, type Detail, type Model } from './protocol.ts';
import { canContinue, ChatActivity, followsLatest, LatestRead } from './screen-state.ts';
import { Busy, Button, Copy, Divider, failure, Field, Heading, Intro, layout, Notice, Panel, Row, Toggle } from './ui';
import { Action, Bar, Composer, Message, Welcome, type CloseMenu } from './chat-ui';

type ScreenProps = { client: Client; active: boolean };

/** An ended session is explained by the sign-in screen, not here. Back in the workspace, the page loads again. */
function useProblem({ client, active }: ScreenProps, reload: () => void) {
  const ended = useRef(false);
  useEffect(() => { if (active && ended.current) { ended.current = false; reload(); } }, [active]);
  return (reason: unknown, hint = '') => {
    if (!client.signedIn) { ended.current = true; return ''; }
    return hint ? `${failure(reason)} ${hint}` : failure(reason);
  };
}

export function Chat({ client, active, menu, initialDraft }: ScreenProps & {
  menu: (close: CloseMenu, conversations?: ReactNode) => ReactNode; initialDraft: string;
}) {
  const thread = useRef<ComponentRef<typeof ScrollView>>(null);
  const follow = useRef(true), position = useRef(0);
  const [pending, setPending] = useState('');
  const [conversations, setConversations] = useState<Conversation[]>([]), [models, setModels] = useState<Model[]>([]);
  const [selected, setSelected] = useState<string | null>(null), [detail, setDetail] = useState<Detail | null>(null);
  const [drafts, setDrafts] = useState<Record<string, string>>({ new: initialDraft }), [partial, setPartial] = useState('');
  const [{ busy, stopping }, setActivity] = useState({ busy: false, stopping: false }), [loading, setLoading] = useState(true), [error, setError] = useState('');
  const continued = useRef(false); // Whether the last thing sent was "Continue".
  const current = useRef(selected), mounted = useRef(true), historyRead = useRef(new LatestRead());
  const activityRef = useRef<ChatActivity | null>(null);
  if (!activityRef.current) activityRef.current = new ChatActivity(value => { if (mounted.current) setActivity(value); });
  const activity = activityRef.current;
  current.current = selected;
  const key = selected || 'new', draft = drafts[key] || '';
  // An interrupted answer exists only on this screen, so it stays until the person refreshes.
  const problem = useProblem({ client, active }, () => partial ? setError(refreshFirst(continued.current, t)) : reload());
  const refresh = async (signal?: AbortSignal) => {
    const [list, model] = await Promise.all([client.json(conversationListSchema, '/conversations?limit=100', 'GET', undefined, signal), client.json(modelsSchema, '/models', 'GET', undefined, signal)]);
    if (!signal?.aborted && mounted.current) { setConversations(list.items); setModels(model.items); }
  };
  useEffect(() => { const stop = new AbortController(); mounted.current = true; void refresh(stop.signal).catch(e => { if (!stop.signal.aborted) setError(problem(e)); }).finally(() => { if (!stop.signal.aborted) setLoading(false); }); return () => { mounted.current = false; stop.abort(); historyRead.current.cancel(); activity.dispose(); }; }, [client]); // The authenticated workspace remounts on account change.
  async function open(id: string | null) {
    if (activity.busy) return;
    setPending('');
    follow.current = true;
    current.current = id; setSelected(id); setDetail(null); setPartial(''); setError('');
    await historyRead.current.run(id ? signal => client.json(detailSchema, `/conversations/${id}`, 'GET', undefined, signal) : null, {
      loading: setLoading, receive: setDetail, failed: e => setError(problem(e)),
    });
  }
  /** Sends the draft, or what "Continue" asks for; then a draft stays as it is. */
  async function send(continuing?: string) {
    const text = continuing ?? draft.trim();
    if (!active || !text) return;
    await activity.send(async operation => {
      historyRead.current.cancel(); setLoading(false); setError(''); setPartial('');
      const request = operation.controller;
      let id = selected;
      const shown = pending ? [...messages, { id: '', role: 'user', content: { text: pending } }] : messages;
      follow.current = true;
      continued.current = !!continuing;
      setPending(text);
      const owns = () => activity.owns(operation) && !request.signal.aborted && mounted.current;
      const read = () => client.json(detailSchema, `/conversations/${id}`, 'GET', undefined, request.signal);
      const show = async (saved: Detail) => {
        setDetail(saved); setPending(''); setPartial('');
        if (!continuing) setDrafts(previous => ({ ...previous, [id!]: '' }));
        await refresh(request.signal);
      };
      try {
        if (id && (!detail || askedAgain(shown, text, !!continuing))) {
          const saved = await read();
          if (!owns()) return;
          if (answeredSince(saved.messages, shown, text, !!continuing)) return await show(saved);
        }
        if (!id) {
          const created = await client.json(conversationSchema, '/conversations', 'POST', { title: [...text].slice(0, 80).join(''), selected_model_id: 'default' }, request.signal);
          if (!owns()) return;
          id = created.id; current.current = id; setSelected(id);
          setDrafts(previous => ({ ...previous, new: '', [created.id]: text }));
        }
        const response = await client.request('/chat/completions', 'POST', { conversation_id: id, content: text, model_id: 'default', stream: true, document_ids: [] }, request.signal);
        if (!response.body) throw new Error(t('Streaming is unavailable. Refresh this conversation before retrying.', 'Die Übertragung ist nicht verfügbar. Bitte aktualisieren Sie dieses Gespräch, bevor Sie es erneut versuchen.'));
        for await (const event of chatEvents(response.body)) {
          if (!owns()) break;
          if (event.kind === 'message_start') { if (event.conversation_id !== id) throw new Error(t('Conversation response was rejected.', 'Die Antwort zu diesem Gespräch wurde abgelehnt.')); operation.run = { conversation: id, id: event.run_id }; }
          if (event.kind === 'content_delta') setPartial(previous => previous + event.text);
          if (event.kind === 'error') throw new Error(answerFailure(event.code, !!continuing, t));
        }
        if (owns()) {
          const saved = await read();
          if (owns()) await show(saved);
        }
      } catch (e) {
        if (owns()) setError(problem(e, refreshFirst(!!continuing, t)));
      }
    });
  }
  async function stop() {
    await activity.stop(async operation => {
      const owned = operation.run, conversation = current.current;
      const stillSelected = () => activity.owns(operation) && mounted.current && current.current === conversation;
      setError(t('Stopped receiving. Checking the saved response…', 'Empfang gestoppt. Die gespeicherte Antwort wird geprüft…'));
      try {
        if (owned) await client.request(`/conversations/${owned.conversation}/cancel`, 'POST', { run_id: owned.id });
        if (conversation) {
          const saved = await client.json(detailSchema, `/conversations/${conversation}`);
          if (stillSelected()) { setDetail(saved); setPending(''); }
        }
        if (stillSelected()) { setPartial(''); setError(t('Stopped. Check the saved response; upstream work may already have completed.', 'Gestoppt. Prüfen Sie die gespeicherte Antwort. Die Verarbeitung kann bereits abgeschlossen sein.')); }
      } catch { if (stillSelected()) setError(t('Stopped receiving. The service could not confirm cancellation; refresh before sending again.', 'Empfang gestoppt. Der Dienst konnte den Abbruch nicht bestätigen. Bitte aktualisieren Sie, bevor Sie erneut senden.')); }
    });
  }
  const messages = detail?.messages.filter(message => message.role !== 'system') ?? [];
  const newestAnswer = messages.findLast(message => message.role === 'assistant');
  const mock = models.some(model => !model.real_inference);
  const empty = !selected && !busy && !partial;
  const available = active && !busy;
  const status = (value: string) => value === 'completed' ? undefined : value === 'cancelled' ? t('Stopped', 'Gestoppt') : t('Failed', 'Fehlgeschlagen');
  const reload = () => {
    if (selected) void open(selected); // Clears the message first. A failure of the list then stays visible.
    void refresh().then(() => { if (!selected) setError(''); }, e => setError(problem(e)));
  };
  return <View style={layout.page}>
    <Bar visible={active} menu={close => menu(close, <>
      <Divider />
      <View style={{ paddingHorizontal: 14 }}><Heading level={2}>{t('Conversations', 'Gespräche')}</Heading></View>
      <View style={{ gap: 2 }}>
        {!conversations.length && <View style={{ paddingHorizontal: 14 }}>
          <Copy muted>{loading ? t('Loading…', 'Wird geladen…') : t('Your conversations will appear here.', 'Hier erscheinen Ihre Gespräche.')}</Copy></View>}
        {conversations.map(row => <Row key={row.id} selected={selected === row.id} disabled={!available}
          onPress={() => { close(); void open(row.id); }}>{row.title}</Row>)}
        <Row disabled={!available} onPress={() => { close(); reload(); }}>{t('Refresh', 'Aktualisieren')}</Row>
      </View>
      {!!models.length && <Divider />}
      {models.map(model => <View key={model.id} style={{ paddingHorizontal: 14 }}>
        <Copy>{model.name}</Copy>
        <Copy muted small>{model.real_inference ? t('Configured model', 'Eingerichtetes Modell') : t('Mock responses', 'Simulierte Antworten')} · {model.backend} · {model.model_identifier}</Copy>
      </View>)}
    </>)}>
      <Action label={t('New conversation', 'Neues Gespräch')} disabled={!available} onPress={() => void open(null)}>+</Action>
    </Bar>
    {mock && <View style={{ alignItems: 'center', paddingTop: 8, paddingHorizontal: 18 }}><Copy small muted>{t('Mock responses', 'Simulierte Antworten')}</Copy></View>}
    <ScrollView ref={thread} style={layout.page} keyboardShouldPersistTaps="handled"
      keyboardDismissMode="on-drag" contentContainerStyle={{ flexGrow: 1, padding: 18, gap: 24 }}
      onScroll={({ nativeEvent: e }) => {
        follow.current = followsLatest(follow.current, position.current, e.contentOffset.y, e.layoutMeasurement.height, e.contentSize.height);
        position.current = e.contentOffset.y;
      }} scrollEventThrottle={64}
      onLayout={() => { if (follow.current && !empty) thread.current?.scrollToEnd({ animated: false }); }}
      onContentSizeChange={() => { if (follow.current && !empty) thread.current?.scrollToEnd({ animated: false }); }}>
      {empty && <Welcome choose={text => setDrafts(previous => ({ ...previous, new: text }))} />}
      {loading && selected !== null && <Busy />}
      {messages.map(message => {
        const shortened = message.role === 'assistant' && isShortened(message.content);
        return <Message key={message.id} mine={message.role === 'user'}
          status={shortened ? t('This answer was shortened.', 'Diese Antwort wurde gekürzt.') : status(message.status)}
          action={shortened && message === newestAnswer && <Action label={t('Continue', 'Fortsetzen')} disabled={!canContinue({ active, busy, pending })}
            onPress={() => void send(continueRequest(german ? 'de' : 'en'))}>{t('Continue', 'Fortsetzen')}</Action>}>
          {messageText(message.content)}
        </Message>;
      })}
      {!!pending && busy && <Message mine>{pending}</Message>}
      {busy && !!pending && !partial && <Busy label={stopping ? t('Stopping…', 'Wird gestoppt…') : t('Thinking…', 'Denkt nach…')} />}
      {!!partial && <Message mine={false} status={busy ? t('Receiving…', 'Wird empfangen…') : t('Not confirmed saved', 'Speicherung nicht bestätigt')}>{partial}</Message>}
      <Notice message={error} error />
      {!!error && <Button secondary disabled={!available} onPress={reload}>{t('Refresh', 'Aktualisieren')}</Button>}
    </ScrollView>
    <Composer value={busy ? '' : draft} disabled={!active || (loading && !!selected)}
      change={value => setDrafts(previous => ({ ...previous, [key]: value }))}
      busy={busy} stopping={stopping} submit={() => void send()} stop={() => void stop()} />
    <View style={{ alignItems: 'center', paddingHorizontal: 18, paddingBottom: 6 }}>
      <Copy small muted>{t('Onesa AI can make mistakes. Check important facts.', 'Onesa AI kann Fehler machen. Prüfen Sie wichtige Fakten.')}</Copy>
    </View>
  </View>;
}

export function Knowledge({ client, active }: ScreenProps) {
  const [documents, setDocuments] = useState<z.infer<typeof documentsSchema>['items']>([]), [query, setQuery] = useState('');
  const [results, setResults] = useState<z.infer<typeof searchSchema> | null>(null), [busy, setBusy] = useState(false), [error, setError] = useState('');
  const [documentsLoading, setDocumentsLoading] = useState(true), [documentsError, setDocumentsError] = useState('');
  const pending = useRef(false), request = useRef<AbortController | null>(null), documentRead = useRef(new LatestRead());
  const problem = useProblem({ client, active }, () => void refreshDocuments());
  async function refreshDocuments() {
    setDocumentsError('');
    await documentRead.current.run(signal => client.json(documentsSchema, `${KNOWLEDGE_DOCUMENTS}?limit=100`, 'GET', undefined, signal), {
      loading: setDocumentsLoading, receive: value => setDocuments(value.items), failed: e => setDocumentsError(problem(e)),
    });
  }
  useEffect(() => { void refreshDocuments(); return () => { documentRead.current.cancel(); request.current?.abort(); }; }, [client]);
  async function search() {
    if (pending.current || !query.trim() || !active) return;
    pending.current = true; setBusy(true); setError(''); const stop = new AbortController(); request.current = stop;
    try { const value = await client.json(searchSchema, KNOWLEDGE_SEARCH, 'POST', { query: query.trim(), document_ids: [] }, stop.signal); if (!stop.signal.aborted) setResults(value); }
    catch (e) { if (!stop.signal.aborted) setError(problem(e)); }
    finally { pending.current = false; if (!stop.signal.aborted) setBusy(false); }
  }
  return <View style={layout.screen}>
    <Intro title={t('Knowledge', 'Wissen')}>{t('Search the documents in your AI workspace.', 'Durchsuchen Sie die Dokumente in Ihrem KI-Arbeitsbereich.')}</Intro>
    <Panel>
      <Field label={t('Search your documents', 'Ihre Dokumente durchsuchen')} value={query} onChangeText={setQuery} maxLength={4000}
        editable={active && !busy} returnKeyType="search" onSubmitEditing={() => void search()} />
      <Button onPress={() => void search()} disabled={!active || busy || !query.trim()} busy={busy}>{busy ? t('Searching…', 'Suche läuft…') : t('Search', 'Suchen')}</Button>
    </Panel>
    <Notice message={error} error />
    {results && <Notice message={results.sources.length
      ? `${results.sources.length === 1 ? t('1 passage found', '1 Textstelle gefunden') : t(`${results.sources.length} passages found`, `${results.sources.length} Textstellen gefunden`)} · ${searchMethod(results.backend, t)}`
      : t('No matching passages. Try other words.', 'Keine passenden Textstellen. Versuchen Sie andere Wörter.')} />}
    {results?.sources.map((source, i) => <Panel key={`${source.document_id}-${source.chunk}-${i}`}>
      <Heading level={2}>{source.title}</Heading><Copy>{source.text}</Copy>
      <Copy small muted>{t('Excerpt', 'Auszug')} {source.chunk + 1} · {source.embedding_version}</Copy>
    </Panel>)}
    <Panel>
      <Heading level={2}>{t('Your documents', 'Ihre Dokumente')}</Heading>
      {documentsLoading && <Busy label={t('Loading documents…', 'Dokumente werden geladen…')} />}<Notice message={documentsError} error />
      {documents.map((row, i) => <View key={row.id} style={{ gap: 2 }}>{i > 0 && <View style={{ marginBottom: 12 }}><Divider /></View>}
        <Copy strong>{row.title}</Copy><Copy small muted>{fileType(row.media_type)} · {searchMethod(row.embedding_version, t)}</Copy></View>)}
      {!documents.length && !documentsLoading && !documentsError && <Copy muted>{t('No documents yet. Upload documents in the web workspace, then refresh this list.', 'Noch keine Dokumente. Laden Sie Dokumente im Web-Arbeitsbereich hoch und aktualisieren Sie dann diese Liste.')}</Copy>}
      <Button secondary disabled={!active || documentsLoading} onPress={() => void refreshDocuments()}>{t('Refresh documents', 'Dokumente aktualisieren')}</Button>
      <Copy small muted>{t('Shows up to 100 documents. Uploads and document removal are available in the web workspace.', 'Zeigt bis zu 100 Dokumente. Hochladen und Entfernen sind im Web-Arbeitsbereich möglich.')}</Copy>
    </Panel>
  </View>;
}

export function Agents({ client, active }: ScreenProps) {
  const [runs, setRuns] = useState<z.infer<typeof agentRunsSchema>['items']>([]), [tools, setTools] = useState<z.infer<typeof toolsSchema>['items']>([]);
  const [allowed, setAllowed] = useState<string[]>([]), [goal, setGoal] = useState(''), [busy, setBusy] = useState(false), [error, setError] = useState(''), [loading, setLoading] = useState(true);
  const pending = useRef(false), request = useRef<AbortController | null>(null);
  const reload = () => void refresh().then(() => setError(''), e => setError(problem(e))).finally(() => setLoading(false));
  const problem = useProblem({ client, active }, () => { setLoading(true); reload(); });
  const refresh = async (signal?: AbortSignal) => { const [history, available] = await Promise.all([client.json(agentRunsSchema, '/agents/runs?limit=50', 'GET', undefined, signal), client.json(toolsSchema, '/agents/tools', 'GET', undefined, signal)]); if (!signal?.aborted) { setRuns(history.items); setTools(available.items.filter(tool => tool.effect === 'local computation')); } };
  useEffect(() => { const stop = new AbortController(); void refresh(stop.signal).catch(e => { if (!stop.signal.aborted) setError(problem(e)); }).finally(() => { if (!stop.signal.aborted) setLoading(false); }); return () => { stop.abort(); request.current?.abort(); }; }, [client]);
  async function run() {
    if (pending.current || !active || !goal.trim() || !allowed.length) return;
    pending.current = true; setBusy(true); setError(''); const stop = new AbortController(); request.current = stop;
    try {
      await client.json(agentRunsSchema.shape.items.element, '/agents/runs', 'POST', { id: Crypto.randomUUID(), goal: goal.trim(), allowed_tools: allowed, steps: [] }, stop.signal);
      if (!stop.signal.aborted) { setGoal(''); await refresh(stop.signal); }
    } catch (e) { if (!stop.signal.aborted) setError(problem(e, t('Refresh history before creating another run.', 'Aktualisieren Sie den Verlauf, bevor Sie einen weiteren Lauf anlegen.'))); }
    finally { pending.current = false; if (!stop.signal.aborted) setBusy(false); }
  }
  const names = allowed.map(name => toolName(name, t)).join(', ');
  return <View style={layout.screen}>
    <Intro title={t('Agents', 'Agenten')}>{t('Run a limited task with only the local tools you select.', 'Führen Sie einen begrenzten Auftrag aus, nur mit den lokalen Werkzeugen Ihrer Wahl.')}</Intro>
    <Panel>
      <Field label={t('Task', 'Auftrag')} value={goal} onChangeText={setGoal} multiline maxLength={4000} editable={active && !busy} />
      <Copy strong>{t('Allowed tools', 'Erlaubte Werkzeuge')}</Copy>
      {tools.map(tool => <Toggle key={tool.name} checked={allowed.includes(tool.name)} disabled={busy || !active}
        onPress={() => setAllowed(previous => previous.includes(tool.name) ? previous.filter(name => name !== tool.name) : [...previous, tool.name])}>{toolName(tool.name, t)}</Toggle>)}
      {loading ? <Busy label={t('Loading tools…', 'Werkzeuge werden geladen…')} /> : !tools.length && !error && <Copy muted>{t('No local tools are available.', 'Keine lokalen Werkzeuge verfügbar.')}</Copy>}
      <Button busy={busy} disabled={busy || !active || !allowed.length || !goal.trim()} onPress={() => Alert.alert(t('Run this task?', 'Diesen Auftrag ausführen?'), t(`Allow these local tools: ${names}.`, `Diese lokalen Werkzeuge erlauben: ${names}.`), [{ text: t('Cancel', 'Abbrechen'), style: 'cancel' }, { text: t('Run task', 'Ausführen'), onPress: () => void run() }])}>{busy ? t('Running…', 'Läuft…') : t('Review and run', 'Prüfen und ausführen')}</Button>
      <Copy small muted>{t('No machine control, external messages or bookings are available here.', 'Maschinensteuerung, externe Nachrichten und Buchungen sind hier nicht möglich.')}</Copy>
    </Panel>
    <Notice message={error} error />
    <Heading level={2}>{t('History', 'Verlauf')}</Heading>
    {!loading && !runs.length && !error && <Copy muted>{t('Finished tasks will appear here.', 'Hier erscheinen abgeschlossene Aufträge.')}</Copy>}
    {runs.map(row => <Panel key={row.id}>
      <View style={{ gap: 2 }}><Heading level={2}>{row.goal}</Heading><Copy small muted>{runStatus(row.status, t)}</Copy></View>
      {row.steps.map((step, i) => { const { title, lines } = runStep(step, t); return <View key={i} style={{ gap: 2 }}>
        <Copy strong>{title}</Copy>{lines.map((line, n) => <Copy key={n}>{line}</Copy>)}
      </View>; })}
    </Panel>)}
    <Button secondary disabled={busy || !active} onPress={reload}>{t('Refresh history', 'Verlauf aktualisieren')}</Button>
  </View>;
}

export function Travel({ client, active }: ScreenProps) {
  const [trips, setTrips] = useState<z.infer<typeof tripsSchema>['items']>([]), [selected, setSelected] = useState<z.infer<typeof tripSchema> | null>(null);
  const [destination, setDestination] = useState(''), [duration, setDuration] = useState('3'), [budget, setBudget] = useState(''), [currency, setCurrency] = useState('EUR'), [preferences, setPreferences] = useState('');
  const [busy, setBusy] = useState(false), [error, setError] = useState(''), [loading, setLoading] = useState(true); const pending = useRef(false), request = useRef<AbortController | null>(null);
  const reload = () => void refresh().then(() => setError(''), e => setError(problem(e))).finally(() => setLoading(false));
  const problem = useProblem({ client, active }, () => { setLoading(true); reload(); });
  const refresh = async (signal?: AbortSignal) => { const value = await client.json(tripsSchema, '/travel/trips?limit=50', 'GET', undefined, signal); if (!signal?.aborted) setTrips(value.items); };
  useEffect(() => { const stop = new AbortController(); void refresh(stop.signal).catch(e => { if (!stop.signal.aborted) setError(problem(e)); }).finally(() => { if (!stop.signal.aborted) setLoading(false); }); return () => { stop.abort(); request.current?.abort(); }; }, [client]);
  async function plan() {
    if (pending.current || !active) return;
    const length = Number(duration), total = amount(budget);
    if (!destination.trim() || !Number.isInteger(length) || length < 1 || length > 14 || !Number.isFinite(total) || total <= 0 || total > 100000000 || !/^[A-Z]{3}$/.test(currency)) { setError(t('Enter a destination, 1 to 14 days, a positive budget and a three-letter currency.', 'Geben Sie ein Reiseziel, 1 bis 14 Tage, ein positives Budget und eine Währung mit drei Buchstaben ein.')); return; }
    pending.current = true; setBusy(true); setError(''); const stop = new AbortController(); request.current = stop;
    try { const trip = await client.json(tripSchema, '/travel/trips', 'POST', { destination: destination.trim(), duration: length, budget: total, currency, preferences }, stop.signal); if (!stop.signal.aborted) { setSelected(trip); await refresh(stop.signal); } }
    catch (e) { if (!stop.signal.aborted) setError(problem(e, t('Check saved trips before submitting again.', 'Prüfen Sie die gespeicherten Reisen, bevor Sie erneut senden.'))); }
    finally { pending.current = false; if (!stop.signal.aborted) setBusy(false); }
  }
  const editable = active && !busy;
  return <View style={layout.screen}>
    <Intro title={t('Travel', 'Reisen')}>{t('Plan an itinerary and keep it with your workspace.', 'Planen Sie eine Reise und bewahren Sie den Plan in Ihrem Arbeitsbereich auf.')}</Intro>
    <Panel>
      <Copy small muted>{t('Suggestions only. Prices, availability and bookings are not verified.', 'Nur Vorschläge. Preise, Verfügbarkeit und Buchungen sind nicht geprüft.')}</Copy>
      <Field label={t('Destination', 'Reiseziel')} value={destination} onChangeText={setDestination} maxLength={200} editable={editable} />
      <Field label={t('Days (1 to 14)', 'Tage (1 bis 14)')} value={duration} onChangeText={setDuration} keyboardType="number-pad" maxLength={2} editable={editable} />
      <Field label={t('Total budget', 'Gesamtbudget')} value={budget} onChangeText={setBudget} keyboardType="decimal-pad" maxLength={12} editable={editable} />
      <Field label={t('Currency', 'Währung')} value={currency} onChangeText={value => setCurrency(value.toUpperCase())} maxLength={3} autoCapitalize="characters" autoCorrect={false} editable={editable} />
      <Field label={t('Interests and wishes', 'Interessen und Wünsche')} value={preferences} onChangeText={setPreferences} multiline maxLength={4000} editable={editable} />
      <Button busy={busy} disabled={!editable} onPress={() => void plan()}>{busy ? t('Planning…', 'Wird geplant…') : t('Create itinerary', 'Reiseplan erstellen')}</Button>
    </Panel>
    <Notice message={error} error />
    {selected && <Panel>
      <View style={{ gap: 2 }}>
        <Heading level={2}>{selected.destination}</Heading>
        <Copy small muted>{selected.itinerary.backend === 'mock' ? t('Mock itinerary', 'Simulierter Reiseplan') : t(`Generated with ${selected.itinerary.backend}`, `Erstellt mit ${selected.itinerary.backend}`)} · {t('revision', 'Fassung')} {selected.revision}</Copy>
      </View>
      <Copy>{selected.notice}</Copy>
      {selected.itinerary.days.map(day => <View key={day.day} style={{ gap: 8 }}>
        <Heading level={2}>{t('Day', 'Tag')} {day.day}</Heading>
        {day.activities.map((item, i) => <View key={i}><Copy strong>{item.title}</Copy><Copy muted>{item.notes}</Copy></View>)}
      </View>)}
      {!!selected.itinerary.assumptions.length && <View style={{ gap: 4 }}>
        <Heading level={2}>{t('Assumptions', 'Annahmen')}</Heading>
        {selected.itinerary.assumptions.map((value, i) => <Copy key={i} muted>{value}</Copy>)}
      </View>}
    </Panel>}
    <Panel>
      <Heading level={2}>{t('Saved trips', 'Gespeicherte Reisen')}</Heading>
      {loading ? <Busy label={t('Loading trips…', 'Reisen werden geladen…')} /> : !trips.length && !error && <Copy muted>{t('Your saved trips will appear here.', 'Hier erscheinen Ihre gespeicherten Reisen.')}</Copy>}
      {trips.map(trip => <Button key={trip.id} secondary selected={selected?.id === trip.id} disabled={busy} onPress={() => setSelected(trip)}>{`${trip.destination} · ${days(trip.duration, t)}`}</Button>)}
      <Button secondary disabled={!editable} onPress={reload}>{t('Refresh trips', 'Reisen aktualisieren')}</Button>
    </Panel>
  </View>;
}
