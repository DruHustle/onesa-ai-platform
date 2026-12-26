import { useEffect, useRef, useState, type ComponentRef } from 'react';
import { Pressable, ScrollView, Text, View } from 'react-native';
import { describeGuestFailure, guestRequest, maxQuestion, recentTurns, type GuestNotice, type Turn } from '../../../packages/api-client/guest-chat';
import { chatEvents } from '../../../packages/api-client/sse';
import { Composer, Message, Welcome } from './chat-ui';
import { ApiError, type Client } from './client';
import { german, t } from './locale';
import { nearLatest } from './screen-state';
import { Copy, layout, Notice, useTheme } from './ui';

/** Chat without an account. The conversation is held in memory only and ends with the app. */
export function GuestChat({ client, disabled, draft, change, turns, setTurns, usedUp, signIn, error }: {
  client: Client; disabled: boolean; draft: string; change: (value: string) => void; turns: Turn[]; setTurns: (turns: Turn[]) => void;
  usedUp: boolean; signIn: () => void; error: string;
}) {
  const color = useTheme();
  const thread = useRef<ComponentRef<typeof ScrollView>>(null), follow = useRef(true);
  const request = useRef<AbortController | null>(null);
  const [partial, setPartial] = useState<string | null>(null);
  const locale = german ? 'de' : 'en';
  const [notice, setNotice] = useState<GuestNotice | null>(usedUp ? describeGuestFailure({ status: 429, code: 'guest_allowance' }, locale) : null);
  const busy = partial !== null, started = turns.length > 0 || busy;
  useEffect(() => () => { request.current?.abort(); request.current = null; }, []);
  async function send() {
    const question = draft.trim();
    if (disabled || !question || request.current) return;
    const asked: Turn[] = [...turns, { id: `${Date.now()}-q`, role: 'user', text: question }];
    const controller = new AbortController();
    request.current = controller; follow.current = true;
    setTurns(asked); change(''); setNotice(null); setPartial('');
    let answer = '', shortened = false, failure: GuestNotice | null = null;
    try {
      const response = await client.request('/guest/chat', 'POST', guestRequest(asked), controller.signal);
      if (!response.body) throw new ApiError(0, 'Streaming is unavailable.');
      for await (const event of chatEvents(response.body)) {
        if (event.kind === 'content_delta') { answer += event.text; if (request.current === controller) setPartial(answer); }
        if (event.kind === 'message_end') shortened = event.truncated === true;
        if (event.kind === 'error') throw new ApiError(0, event.message, event.code);
      }
    } catch (reason) {
      const known = reason instanceof ApiError;
      failure = describeGuestFailure({ status: known ? reason.status : 0, code: known ? reason.code : '', stopped: controller.signal.aborted, network: !known && !answer }, locale);
    }
    if (request.current !== controller) return; // The chat was left or replaced.
    request.current = null;
    setTurns(answer ? [...asked, { id: `${Date.now()}-a`, role: 'assistant', text: answer, ...(shortened ? { shortened } : {}) }] : turns);
    if (!answer) change(question);
    setPartial(null); setNotice(failure);
  }
  return <>
    <ScrollView ref={thread} style={layout.page} keyboardShouldPersistTaps="handled" keyboardDismissMode="on-drag" scrollEventThrottle={64}
      onScroll={({ nativeEvent: { contentOffset, layoutMeasurement, contentSize } }) => { follow.current = nearLatest(contentOffset.y, layoutMeasurement.height, contentSize.height); }}
      onContentSizeChange={() => { if (started && follow.current) thread.current?.scrollToEnd({ animated: false }); }}
      contentContainerStyle={{ flexGrow: 1, padding: 18, gap: 22, justifyContent: started ? 'flex-start' : 'center' }}>
      {!started && <Welcome choose={change} />}
      {turns.map(turn => <Message key={turn.id} mine={turn.role === 'user'}
        status={turn.shortened ? t('This answer was shortened. Sign in for longer answers.', 'Diese Antwort wurde gekürzt. Melden Sie sich für längere Antworten an.') : undefined}>{turn.text}</Message>)}
      {busy && <Message mine={false}>{partial || t('Writing…', 'Antwort wird geschrieben…')}</Message>}
    </ScrollView>
    <View style={{ paddingHorizontal: 18, gap: 4 }}>
      <Notice message={error} error />
      {!!notice && <Notice message={notice.text} />}
      {notice?.signIn && <Pressable accessibilityRole="button" accessibilityState={{ disabled }} disabled={disabled} onPress={signIn} style={{ minHeight: 44, justifyContent: 'center' }}>
        <Text style={[layout.text, { fontWeight: '700', color: color.accent }]}>{t('Sign in with Onesa', 'Mit Onesa anmelden')}</Text>
      </Pressable>}
    </View>
    <Composer value={draft} change={change} limit={maxQuestion} submit={() => void send()} stop={() => request.current?.abort()} busy={busy} disabled={disabled} />
    <View style={{ alignItems: 'center', paddingHorizontal: 18, paddingBottom: 8 }}>
      <Text style={[layout.small, { color: color.muted, textAlign: 'center' }]}>
        {recentTurns(turns).length < turns.length ? `${t('Only your latest messages are considered.', 'Nur Ihre neuesten Nachrichten werden berücksichtigt.')} ` : ''}
        {t('AI can make mistakes. Check important information. This chat is not saved.', 'KI kann Fehler machen. Prüfen Sie wichtige Informationen. Dieser Chat wird nicht gespeichert.')}
      </Text>
    </View>
  </>;
}
