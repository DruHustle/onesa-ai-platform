import { useEffect, useRef, useState, type ComponentRef } from 'react';
import { AccessibilityInfo, Keyboard, Platform, Pressable, ScrollView, Text, TextInput, View } from 'react-native';
import { describeGuestFailure, guestRequest, maxQuestion, recentTurns, type GuestFailure, type Turn } from '../../../packages/api-client/guest-chat';
import { chatEvents } from '../../../packages/api-client/sse';
import { Composer, Message, Welcome } from './chat-ui';
import { ApiError, type Client } from './client';
import { german, t } from './locale';
import { followsLatest } from './screen-state';
import { Busy, layout, Notice, useTheme } from './ui';

/** Chat without an account. The conversation is held in memory only and ends with the app. */
export function GuestChat({ client, disabled, draft, change, turns, setTurns, limit, signIn, error, clearError }: {
  client: Client; disabled: boolean; draft: string; change: (value: string) => void; turns: Turn[]; setTurns: (turns: Turn[]) => void;
  limit: GuestFailure | null; signIn: () => void; error: string; clearError: () => void;
}) {
  const color = useTheme();
  // A chat that opens while someone is writing takes over the keyboard from the box it replaces.
  // On Android a box keeps its focus after the back button has closed the keyboard.
  const [writing] = useState(() => !!TextInput.State.currentlyFocusedInput() && (Platform.OS !== 'android' || Keyboard.isVisible()));
  const thread = useRef<ComponentRef<typeof ScrollView>>(null), follow = useRef(true), position = useRef(0);
  const request = useRef<AbortController | null>(null);
  const [partial, setPartial] = useState<string | null>(null);
  const locale = german ? 'de' : 'en';
  const [problem, setProblem] = useState<GuestFailure | null>(limit);
  const notice = problem && describeGuestFailure(problem, locale);
  const busy = partial !== null, started = turns.length > 0 || busy;
  // Leaving the chat ends the request. What was written so far, or the question, is still kept by the app.
  useEffect(() => () => { request.current?.abort(); }, []);
  const latest = () => { if (started && follow.current) thread.current?.scrollToEnd({ animated: false }); };
  async function send() {
    const question = draft.trim();
    if (disabled || !question || request.current) return;
    const asked: Turn[] = [...turns, { id: `${Date.now()}-q`, role: 'user', text: question }];
    const controller = new AbortController();
    request.current = controller; follow.current = true;
    setTurns(asked); change(''); clearError(); setProblem(null); setPartial('');
    let answer = '', shortened = false, failure: GuestFailure | null = null;
    try {
      const response = await client.request('/guest/chat', 'POST', guestRequest(asked), controller.signal);
      if (!response.body) throw new ApiError(0, 'Streaming is unavailable.');
      for await (const event of chatEvents(response.body)) {
        if (event.kind === 'content_delta') { answer += event.text; setPartial(answer); }
        if (event.kind === 'message_end') shortened = event.truncated === true;
        if (event.kind === 'error') throw new ApiError(0, event.message, event.code);
      }
    } catch (reason) {
      const known = reason instanceof ApiError, code = known ? reason.code : '';
      failure = { status: known ? reason.status : 0, code, stopped: controller.signal.aborted, network: !answer && !code && (!known || !reason.status) };
    }
    request.current = null;
    const answered = !!answer.trim();
    setTurns(answered ? [...asked, { id: `${Date.now()}-a`, role: 'assistant', text: answer, ...(shortened ? { shortened } : {}) }] : turns);
    if (!answered) change(question);
    else if (!failure) AccessibilityInfo.announceForAccessibility(t('Answer ready.', 'Antwort fertig.'));
    setPartial(null); setProblem(failure ?? (answered ? null : { status: 0, code: 'interrupted' }));
  }
  return <>
    <ScrollView ref={thread} style={layout.page} keyboardShouldPersistTaps="handled" keyboardDismissMode="on-drag" scrollEventThrottle={64}
      onScroll={({ nativeEvent: { contentOffset, layoutMeasurement, contentSize } }) => {
        follow.current = followsLatest(follow.current, position.current, contentOffset.y, layoutMeasurement.height, contentSize.height);
        position.current = contentOffset.y;
      }}
      onLayout={latest} onContentSizeChange={latest}
      contentContainerStyle={{ flexGrow: 1, padding: 18, gap: 22, justifyContent: started ? 'flex-start' : 'center' }}>
      {!started && <Welcome choose={change} />}
      {turns.map(turn => <Message key={turn.id} mine={turn.role === 'user'}
        status={turn.shortened ? t('This answer was shortened. Sign in for longer answers.', 'Diese Antwort wurde gekürzt. Melden Sie sich für längere Antworten an.') : undefined}>{turn.text}</Message>)}
      {busy && (partial.trim() ? <Message mine={false}>{partial}</Message> : <Busy label={t('Writing…', 'Antwort wird geschrieben…')} />)}
    </ScrollView>
    <View style={{ paddingHorizontal: 18, gap: 4 }}>
      <Notice message={error} error />
      {!!notice && <Notice message={notice.text} />}
      {notice?.signIn && <Pressable accessibilityRole="button" accessibilityState={{ disabled }} disabled={disabled} onPress={signIn} style={{ minHeight: 44, justifyContent: 'center' }}>
        <Text style={[layout.text, { fontWeight: '700', color: color.accent }]}>{t('Sign in with Onesa', 'Mit Onesa anmelden')}</Text>
      </Pressable>}
    </View>
    <Composer focus={writing} value={draft} change={change} limit={maxQuestion} submit={() => void send()} stop={() => request.current?.abort()} busy={busy} disabled={disabled} />
    <View style={{ alignItems: 'center', paddingHorizontal: 18, paddingBottom: 8 }}>
      <Text style={[layout.small, { color: color.muted, textAlign: 'center' }]}>
        {recentTurns(turns).length < turns.length ? `${t('Only your latest messages are considered.', 'Nur Ihre neuesten Nachrichten werden berücksichtigt.')} ` : ''}
        {t('AI can make mistakes. Check important information. This chat is not saved.', 'KI kann Fehler machen. Prüfen Sie wichtige Informationen. Dieser Chat wird nicht gespeichert.')}
      </Text>
    </View>
  </>;
}
