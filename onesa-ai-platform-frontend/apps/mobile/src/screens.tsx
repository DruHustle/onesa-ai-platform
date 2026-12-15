import { useEffect, useRef, useState, type ComponentRef, type ReactNode } from 'react';
import { Alert, Pressable, ScrollView, View } from 'react-native';
import * as Crypto from 'expo-crypto';
import { z } from 'zod';
import { chatEvents } from '../../../packages/api-client/sse';
import { Client } from './client.ts';
import { agentRunsSchema, conversationListSchema, conversationSchema, detailSchema, documentsSchema, KNOWLEDGE_DOCUMENTS, KNOWLEDGE_SEARCH, messageText, modelsSchema, searchSchema, toolsSchema, tripSchema, tripsSchema, type Conversation, type Detail, type Model } from './protocol.ts';
import { ChatActivity, LatestRead, nearLatest } from './screen-state.ts';
import { Busy, Button, Copy, failure, Field, Heading, layout, Notice, Panel } from './ui';

import { Action, Bar, Composer, Message, Welcome } from './chat-ui';

type ScreenProps = { client: Client; active: boolean };

export function Chat({ client, active, menu, initialDraft }: ScreenProps & {
  menu: (close: () => void) => ReactNode; initialDraft: string;
}) {
  const thread = useRef<ComponentRef<typeof ScrollView>>(null);
  const follow = useRef(true);
  const [pending, setPending] = useState('');
  const [conversations, setConversations] = useState<Conversation[]>([]), [models, setModels] = useState<Model[]>([]);
  const [selected, setSelected] = useState<string | null>(null), [detail, setDetail] = useState<Detail | null>(null);
  const [drafts, setDrafts] = useState<Record<string, string>>({ new: initialDraft }), [partial, setPartial] = useState('');
  const [{ busy, stopping }, setActivity] = useState({ busy: false, stopping: false }), [loading, setLoading] = useState(true), [error, setError] = useState('');
  const current = useRef(selected), mounted = useRef(true), historyRead = useRef(new LatestRead());
  const activityRef = useRef<ChatActivity | null>(null);
  if (!activityRef.current) activityRef.current = new ChatActivity(value => { if (mounted.current) setActivity(value); });
  const activity = activityRef.current;
  current.current = selected;
  const key = selected || 'new', draft = drafts[key] || '';
  const refresh = async (signal?: AbortSignal) => {
    const [list, model] = await Promise.all([client.json(conversationListSchema, '/conversations?limit=100', 'GET', undefined, signal), client.json(modelsSchema, '/models', 'GET', undefined, signal)]);
    if (!signal?.aborted && mounted.current) { setConversations(list.items); setModels(model.items); }
  };
  useEffect(() => { const stop = new AbortController(); mounted.current = true; void refresh(stop.signal).catch(e => { if (!stop.signal.aborted) setError(failure(e)); }).finally(() => { if (!stop.signal.aborted) setLoading(false); }); return () => { mounted.current = false; stop.abort(); historyRead.current.cancel(); activity.dispose(); }; }, [client]); // The authenticated workspace remounts on account change.
  async function open(id: string | null) {
    if (activity.busy) return;
    setPending('');
    follow.current = true;
    current.current = id; setSelected(id); setDetail(null); setPartial(''); setError('');
    await historyRead.current.run(id ? signal => client.json(detailSchema, `/conversations/${id}`, 'GET', undefined, signal) : null, {
      loading: setLoading, receive: setDetail, failed: e => setError(failure(e)),
    });
  }
  async function send() {
    if (!active || !draft.trim()) return;
    await activity.send(async operation => {
      historyRead.current.cancel(); setLoading(false); setError(''); setPartial('');
      const request = operation.controller;
      let id = selected;
      const text = draft.trim();
      follow.current = true;
      setPending(text);
      const owns = () => activity.owns(operation) && !request.signal.aborted && mounted.current;
      try {
        if (!id) {
          const created = await client.json(conversationSchema, '/conversations', 'POST', { title: text.slice(0, 80), selected_model_id: 'default' }, request.signal);
          if (!owns()) return;
          id = created.id; current.current = id; setSelected(id);
          setDrafts(previous => ({ ...previous, new: '', [created.id]: text }));
        }
        const response = await client.request('/chat/completions', 'POST', { conversation_id: id, content: text, model_id: 'default', stream: true, document_ids: [] }, request.signal);
        if (!response.body) throw new Error('Streaming is unavailable. Refresh this conversation before retrying.');
        for await (const event of chatEvents(response.body)) {
          if (!owns()) break;
          if (event.kind === 'message_start') { if (event.conversation_id !== id) throw new Error('Conversation response was rejected.'); operation.run = { conversation: id, id: event.run_id }; }
          if (event.kind === 'content_delta') setPartial(previous => previous + event.text);
          if (event.kind === 'error') throw new Error('The response could not finish. Refresh to see its saved status before trying again.');
        }
        if (owns()) {
          const saved = await client.json(detailSchema, `/conversations/${id}`, 'GET', undefined, request.signal);
          if (!owns()) return;
          setDetail(saved); setPending(''); setPartial(''); setDrafts(previous => ({ ...previous, [id!]: '' }));
          await refresh(request.signal);
        }
      } catch (e) {
        if (owns()) setError(`${failure(e)} Refresh the conversation before sending again; your message may already be saved.`);
      }
    });
  }
  async function stop() {
    await activity.stop(async operation => {
      const owned = operation.run, conversation = current.current;
      const stillSelected = () => activity.owns(operation) && mounted.current && current.current === conversation;
      setError('Stopped receiving. Checking the saved response…');
      try {
        if (owned) await client.request(`/conversations/${owned.conversation}/cancel`, 'POST', { run_id: owned.id });
        if (conversation) {
          const saved = await client.json(detailSchema, `/conversations/${conversation}`);
          if (stillSelected()) { setDetail(saved); setPending(''); }
        }
        if (stillSelected()) { setPartial(''); setError('Stopped. Check the saved response; upstream work may already have completed.'); }
      } catch { if (stillSelected()) setError('Stopped receiving. The service could not confirm cancellation; refresh before sending again.'); }
    });
  }
  const messages = detail?.messages.filter(message => message.role !== 'system') ?? [];
  const mock = models.some(model => !model.real_inference);
  const empty = !selected && !busy && !partial;
  const available = active && !busy;
  return <View style={layout.page}>
    <Bar title="Onesa AI" visible={active} menu={close => <>
      {menu(close)}
      <Button secondary disabled={!available} onPress={() => {
        close(); void (selected ? open(selected) : refresh()).catch(e => setError(failure(e)));
      }}>Refresh</Button>
      {models.map(model => <View key={model.id}>
        <Copy>{model.name}</Copy>
        <Copy muted small>{model.real_inference ? 'Configured model' : 'Mock responses'} · {model.backend} · {model.model_identifier}</Copy>
      </View>)}
      <Heading level={2}>Recent conversations</Heading>
      {!conversations.length && <Copy muted>{loading ? 'Loading…' : 'No conversations yet'}</Copy>}
      {conversations.map(row => <Pressable key={row.id} accessibilityRole="button"
        accessibilityState={{ selected: selected === row.id, disabled: !available }}
        style={{ minHeight: 44, justifyContent: 'center' }} disabled={!available}
        onPress={() => { close(); void open(row.id); }}>
        <Copy>{row.title}</Copy>
      </Pressable>)}
    </>}>
      <Action label="New conversation" disabled={!available} onPress={() => void open(null)}>+</Action>
    </Bar>
    {mock && <View style={{ alignItems: 'center' }}><Copy small muted>Mock responses</Copy></View>}
    <ScrollView ref={thread} style={layout.page} keyboardShouldPersistTaps="handled"
      keyboardDismissMode="on-drag" contentContainerStyle={{ flexGrow: 1, padding: 18, gap: 18 }}
      onScroll={({ nativeEvent: e }) => {
        follow.current = nearLatest(e.contentOffset.y, e.layoutMeasurement.height, e.contentSize.height);
      }} scrollEventThrottle={64}
      onLayout={() => { if (follow.current) thread.current?.scrollToEnd({ animated: false }); }}
      onContentSizeChange={() => { if (follow.current) thread.current?.scrollToEnd({ animated: false }); }}>
      {empty && <Welcome />}
      {loading && selected !== null && <Busy />}
      {messages.map(message => <Message key={message.id} mine={message.role === 'user'} status={message.status}>
        {messageText(message.content)}
      </Message>)}
      {!!pending && busy && <Message mine>{pending}</Message>}
      {busy && !!pending && !partial && <Busy label={stopping ? 'Stopping…' : 'Thinking…'} />}
      {!!partial && <Message mine={false} status={busy ? 'Receiving…' : 'Not confirmed saved'}>{partial}</Message>}
      <Notice message={error} error />
      {!!error && <Button secondary disabled={!available} onPress={() => void (selected ? open(selected) : refresh().then(() => setError(''))).catch(e => setError(failure(e)))}>Refresh</Button>}
    </ScrollView>
    <Composer value={busy ? '' : draft} disabled={!active || (loading && !!selected)}
      change={value => setDrafts(previous => ({ ...previous, [key]: value }))}
      busy={busy} stopping={stopping} submit={() => void send()} stop={() => void stop()} />
    {!empty && <View style={{ alignItems: 'center', paddingBottom: 4 }}>
      <Copy small muted>Onesa AI can make mistakes. Check important facts.</Copy>
    </View>}
  </View>;
}

export function Knowledge({ client, active }: ScreenProps) {
  const [documents, setDocuments] = useState<z.infer<typeof documentsSchema>['items']>([]), [query, setQuery] = useState('');
  const [results, setResults] = useState<z.infer<typeof searchSchema> | null>(null), [busy, setBusy] = useState(false), [error, setError] = useState('');
  const [documentsLoading, setDocumentsLoading] = useState(true), [documentsError, setDocumentsError] = useState('');
  const pending = useRef(false), request = useRef<AbortController | null>(null), documentRead = useRef(new LatestRead());
  async function refreshDocuments() {
    setDocumentsError('');
    await documentRead.current.run(signal => client.json(documentsSchema, `${KNOWLEDGE_DOCUMENTS}?limit=100`, 'GET', undefined, signal), {
      loading: setDocumentsLoading, receive: value => setDocuments(value.items), failed: e => setDocumentsError(failure(e)),
    });
  }
  useEffect(() => { void refreshDocuments(); return () => { documentRead.current.cancel(); request.current?.abort(); }; }, [client]);
  async function search() {
    if (pending.current || !query.trim() || !active) return;
    pending.current = true; setBusy(true); setError(''); const stop = new AbortController(); request.current = stop;
    try { const value = await client.json(searchSchema, KNOWLEDGE_SEARCH, 'POST', { query: query.trim(), document_ids: [] }, stop.signal); if (!stop.signal.aborted) setResults(value); }
    catch (e) { if (!stop.signal.aborted) setError(failure(e)); }
    finally { pending.current = false; if (!stop.signal.aborted) setBusy(false); }
  }
  return <View style={{ gap: 16 }}><Heading>Knowledge</Heading><Copy muted>Search the documents in your AI workspace.</Copy>
    <Panel><Field label="Search your documents" value={query} onChangeText={setQuery} maxLength={4000} editable={active && !busy} /><Button onPress={() => void search()} disabled={!active || busy || !query.trim()}>{busy ? 'Searching…' : 'Search'}</Button></Panel>
    <Notice message={error} error />
    {results && <Copy muted>{results.sources.length} sources · {results.backend} retrieval</Copy>}
    {results?.sources.map((source, i) => <Panel key={`${source.document_id}-${source.chunk}-${i}`}><Heading level={2}>{source.title}</Heading><Copy>{source.text}</Copy><Copy small muted>Source chunk {source.chunk} · {source.embedding_version}</Copy></Panel>)}
    <Panel><Heading level={2}>Your documents</Heading><Button secondary disabled={!active || documentsLoading} onPress={() => void refreshDocuments()}>Refresh documents</Button>
      {documentsLoading && <Busy label="Loading documents…" />}<Notice message={documentsError} error />
      {documents.length ? documents.map(row => <View key={row.id}><Copy>{row.title}</Copy><Copy small muted>{row.media_type} · {row.embedding_version}</Copy></View>) : !documentsLoading && <Copy muted>No documents loaded. Upload documents in the web workspace, then refresh this list.</Copy>}<Copy small muted>Shows up to 100 documents. Uploads and document removal are available in the web workspace.</Copy></Panel>
  </View>;
}

export function Agents({ client, active }: ScreenProps) {
  const [runs, setRuns] = useState<z.infer<typeof agentRunsSchema>['items']>([]), [tools, setTools] = useState<z.infer<typeof toolsSchema>['items']>([]);
  const [allowed, setAllowed] = useState<string[]>([]), [goal, setGoal] = useState(''), [busy, setBusy] = useState(false), [error, setError] = useState('');
  const pending = useRef(false), request = useRef<AbortController | null>(null);
  const refresh = async (signal?: AbortSignal) => { const [history, available] = await Promise.all([client.json(agentRunsSchema, '/agents/runs?limit=50', 'GET', undefined, signal), client.json(toolsSchema, '/agents/tools', 'GET', undefined, signal)]); if (!signal?.aborted) { setRuns(history.items); setTools(available.items.filter(tool => tool.effect === 'local computation')); } };
  useEffect(() => { const stop = new AbortController(); void refresh(stop.signal).catch(e => { if (!stop.signal.aborted) setError(failure(e)); }); return () => { stop.abort(); request.current?.abort(); }; }, [client]);
  async function run() {
    if (pending.current || !active || !goal.trim() || !allowed.length) return;
    pending.current = true; setBusy(true); setError(''); const stop = new AbortController(); request.current = stop;
    try {
      await client.json(agentRunsSchema.shape.items.element, '/agents/runs', 'POST', { id: Crypto.randomUUID(), goal: goal.trim(), allowed_tools: allowed, steps: [] }, stop.signal);
      if (!stop.signal.aborted) { setGoal(''); await refresh(stop.signal); }
    } catch (e) { if (!stop.signal.aborted) setError(`${failure(e)} Refresh history before creating another run.`); }
    finally { pending.current = false; if (!stop.signal.aborted) setBusy(false); }
  }
  return <View style={{ gap: 16 }}><Heading>Agents</Heading><Copy muted>Run a bounded task with the local tools you explicitly select.</Copy>
    <Panel><Field label="Task" value={goal} onChangeText={setGoal} multiline maxLength={4000} editable={active && !busy} />
      <Copy>Allowed tools</Copy>{tools.map(tool => <Button key={tool.name} secondary selected={allowed.includes(tool.name)} disabled={busy || !active} onPress={() => setAllowed(previous => previous.includes(tool.name) ? previous.filter(name => name !== tool.name) : [...previous, tool.name])}>{`${allowed.includes(tool.name) ? '✓ ' : ''}${tool.name}`}</Button>)}
      {!tools.length && <Copy muted>No local tools are available.</Copy>}
      <Button disabled={busy || !active || !allowed.length || !goal.trim()} onPress={() => Alert.alert('Run this task?', `Allow these local tools: ${allowed.join(', ')}.`, [{ text: 'Cancel', style: 'cancel' }, { text: 'Run task', onPress: () => void run() }])}>{busy ? 'Running…' : 'Review and run'}</Button><Copy small muted>No machine control, external messages or bookings are available here.</Copy>
    </Panel><Notice message={error} error /><Button secondary disabled={busy || !active} onPress={() => void refresh().catch(e => setError(failure(e)))}>Refresh history</Button>
    {runs.map(row => <Panel key={row.id}><Heading level={2}>{row.goal}</Heading><Copy muted>{row.status}</Copy>{row.steps.map((step, i) => <Copy key={i}>{JSON.stringify(step, null, 2)}</Copy>)}</Panel>)}
  </View>;
}

export function Travel({ client, active }: ScreenProps) {
  const [trips, setTrips] = useState<z.infer<typeof tripsSchema>['items']>([]), [selected, setSelected] = useState<z.infer<typeof tripSchema> | null>(null);
  const [destination, setDestination] = useState(''), [duration, setDuration] = useState('3'), [budget, setBudget] = useState(''), [currency, setCurrency] = useState('EUR'), [preferences, setPreferences] = useState('');
  const [busy, setBusy] = useState(false), [error, setError] = useState(''); const pending = useRef(false), request = useRef<AbortController | null>(null);
  const refresh = async (signal?: AbortSignal) => { const value = await client.json(tripsSchema, '/travel/trips?limit=50', 'GET', undefined, signal); if (!signal?.aborted) setTrips(value.items); };
  useEffect(() => { const stop = new AbortController(); void refresh(stop.signal).catch(e => { if (!stop.signal.aborted) setError(failure(e)); }); return () => { stop.abort(); request.current?.abort(); }; }, [client]);
  async function plan() {
    if (pending.current || !active) return;
    const days = Number(duration), amount = Number(budget);
    if (!destination.trim() || !Number.isInteger(days) || days < 1 || days > 14 || !Number.isFinite(amount) || amount <= 0 || amount > 100000000 || !/^[A-Z]{3}$/.test(currency)) { setError('Enter a destination, 1–14 days, a positive budget and a three-letter currency.'); return; }
    pending.current = true; setBusy(true); setError(''); const stop = new AbortController(); request.current = stop;
    try { const trip = await client.json(tripSchema, '/travel/trips', 'POST', { destination: destination.trim(), duration: days, budget: amount, currency, preferences }, stop.signal); if (!stop.signal.aborted) { setSelected(trip); await refresh(stop.signal); } }
    catch (e) { if (!stop.signal.aborted) setError(`${failure(e)} Check saved trips before submitting again.`); }
    finally { pending.current = false; if (!stop.signal.aborted) setBusy(false); }
  }
  return <View style={{ gap: 16 }}><Heading>Travel</Heading><Copy muted>Plan an itinerary and keep it with your workspace.</Copy><Panel><Copy>Suggestions only. Prices, availability and bookings are not verified.</Copy>
    <Field label="Destination" value={destination} onChangeText={setDestination} maxLength={200} editable={active && !busy} /><Field label="Days (1–14)" value={duration} onChangeText={setDuration} keyboardType="number-pad" maxLength={2} editable={active && !busy} /><Field label="Budget" value={budget} onChangeText={setBudget} keyboardType="decimal-pad" maxLength={12} editable={active && !busy} /><Field label="Currency" value={currency} onChangeText={value => setCurrency(value.toUpperCase())} maxLength={3} autoCapitalize="characters" editable={active && !busy} /><Field label="Preferences" value={preferences} onChangeText={setPreferences} multiline maxLength={4000} editable={active && !busy} /><Button disabled={!active || busy} onPress={() => void plan()}>{busy ? 'Planning…' : 'Create itinerary'}</Button>
    </Panel><Notice message={error} error /><Panel><Heading level={2}>Saved trips</Heading><Button secondary disabled={busy || !active} onPress={() => void refresh().catch(e => setError(failure(e)))}>Refresh trips</Button>{trips.map(trip => <Button key={trip.id} secondary selected={selected?.id === trip.id} disabled={busy} onPress={() => setSelected(trip)}>{`${trip.destination} · ${trip.duration} days`}</Button>)}</Panel>
    {selected && <Panel><Heading level={2}>{selected.destination}</Heading><Copy muted>{selected.itinerary.backend === 'mock' ? 'Mock itinerary' : `Generated with ${selected.itinerary.backend}`} · revision {selected.revision}</Copy><Copy>{selected.notice}</Copy>{selected.itinerary.days.map(day => <View key={day.day} style={{ gap: 8 }}><Heading level={2}>Day {day.day}</Heading>{day.activities.map((item, i) => <View key={i}><Copy>{item.title}</Copy><Copy muted>{item.notes}</Copy></View>)}</View>)}{selected.itinerary.assumptions.map((value, i) => <Copy key={i} muted>{value}</Copy>)}</Panel>}
  </View>;
}
