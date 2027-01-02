import test from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '../src/client.ts';
import { detailSchema, documentsSchema, KNOWLEDGE_DOCUMENTS, messageText } from '../src/protocol.ts';
import { ChatActivity, LatestRead } from '../src/screen-state.ts';
import { isShortened } from '../../../packages/api-client/saved-answer.ts';

const deferred = () => Promise.withResolvers();
const aborted = signal => signal.aborted ? Promise.resolve() : new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
const id = '765fd0f2-9f1b-48a6-bf1e-b5887b871458';

function readView() {
  const state = { loading: false, value: null, error: null };
  return {
    state,
    observers: {
      loading(value) { state.loading = value; },
      receive(value) { state.value = value; },
      failed(error) { state.error = error; },
    },
  };
}

test('a saved conversation keeps the text and the mark of a shortened answer', () => {
  const at = '2027-01-01T08:00:00Z', message = (sequence, role, content) => ({ id, role, content, status: 'completed', sequence });
  const { messages } = detailSchema.parse({
    conversation: { id, title: 'Plan', selected_model_id: 'default', created_at: at, updated_at: at },
    messages: [message(1, 'user', { text: 'Plan' }), message(2, 'assistant', { text: 'Half', truncated: true }), message(3, 'assistant', { text: 'Whole' })],
  });
  assert.deepEqual(messages.map(({ content }) => [messageText(content), isShortened(content)]), [['Plan', false], ['Half', true], ['Whole', false]]);
});

test('new conversation settles loading and ignores a late previous history response', async () => {
  const reader = new LatestRead(), pending = deferred(), view = readView();
  let signal;
  const previous = reader.run(value => { signal = value; return pending.promise; }, view.observers);
  assert.equal(view.state.loading, true);
  await reader.run(null, view.observers);
  assert.equal(signal.aborted, true);
  assert.deepEqual(view.state, { loading: false, value: null, error: null });
  // A transport that finishes despite cancellation must not restore old history.
  pending.resolve({ conversation: id, text: 'Previous conversation' });
  await previous;
  assert.deepEqual(view.state, { loading: false, value: null, error: null });
});

test('a later refresh of the same conversation owns detail and loading', async () => {
  const reader = new LatestRead(), older = deferred(), newer = deferred(), view = readView();
  const previous = reader.run(() => older.promise, view.observers);
  const current = reader.run(() => newer.promise, view.observers);
  older.reject(new Error('Superseded history failed'));
  await previous;
  assert.equal(view.state.loading, true);
  assert.equal(view.state.error, null);
  newer.resolve({ conversation: id, text: 'Latest saved response' });
  await current;
  assert.deepEqual(view.state, { loading: false, value: { conversation: id, text: 'Latest saved response' }, error: null });
});

test('leaving a workspace discards its pending document read and notifications', async () => {
  const reader = new LatestRead(), pending = deferred(), updates = [];
  const load = reader.run(() => pending.promise, {
    loading: value => updates.push(['loading', value]),
    receive: value => updates.push(['receive', value]),
    failed: error => updates.push(['failed', error]),
  });
  reader.cancel();
  pending.resolve({ items: ['Old account document'] });
  await load;
  assert.deepEqual(updates, [['loading', true]]);
});

test('Stop keeps a new send and duplicate cancellation blocked until saved-state readback settles', async () => {
  const states = [], activity = new ChatActivity(state => states.push(state));
  const cancel = deferred(), readback = deferred(), secondStream = deferred();
  let firstOperation, secondOperation, cancelled = 0, submissions = 0, display = '';
  const firstSend = activity.send(async operation => {
    firstOperation = operation;
    operation.run = { conversation: id, id: 'old-run' };
    await aborted(operation.controller.signal);
  });
  const stopping = activity.stop(async operation => {
    assert.equal(operation, firstOperation);
    assert.deepEqual(operation.run, { conversation: id, id: 'old-run' });
    cancelled++;
    await cancel.promise;
    await readback.promise;
    if (activity.owns(operation)) display = 'Old run stopped';
  });
  await firstSend;
  assert.equal(firstOperation.controller.signal.aborted, true);
  assert.equal(await activity.send(async () => { submissions++; }), false);
  assert.equal(await activity.stop(async () => { cancelled++; }), false);
  assert.equal(submissions, 0);
  assert.equal(cancelled, 1);
  assert.deepEqual(states.at(-1), { busy: true, stopping: true });
  cancel.resolve();
  await Promise.resolve();
  assert.equal(activity.busy, true);
  readback.resolve();
  await stopping;
  assert.deepEqual(states.at(-1), { busy: false, stopping: false });
  const next = activity.send(async operation => {
    secondOperation = operation;
    operation.run = { conversation: id, id: 'new-run' };
    display = 'New response';
    submissions++;
    await secondStream.promise;
  });
  assert.notEqual(secondOperation, firstOperation);
  assert.equal(activity.owns(firstOperation), false);
  assert.equal(activity.owns(secondOperation), true);
  assert.equal(display, 'New response');
  assert.equal(submissions, 1);
  secondStream.resolve();
  await next;
});

test('an early cancellation readback still waits for the aborted send to unwind', async () => {
  const states = [], activity = new ChatActivity(state => states.push(state)), stream = deferred();
  const send = activity.send(() => stream.promise);
  await activity.stop(async () => {});
  assert.deepEqual(states.at(-1), { busy: true, stopping: true });
  assert.equal(await activity.send(async () => assert.fail('Overlapping send')), false);
  assert.equal(await activity.stop(async () => assert.fail('Duplicate Stop')), false);
  stream.resolve();
  await send;
  assert.deepEqual(states.at(-1), { busy: false, stopping: false });
});

test('a failed cancellation settles ownership without retrying its write', async () => {
  const activity = new ChatActivity(() => {});
  let calls = 0;
  const sending = activity.send(operation => aborted(operation.controller.signal));
  await assert.rejects(activity.stop(async () => { calls++; throw new Error('Unknown cancellation outcome'); }), /Unknown cancellation/);
  await sending;
  assert.equal(calls, 1);
  assert.equal(activity.busy, false);
});

test('completion from a disposed workspace cannot release a newer operation', async () => {
  const states = [], activity = new ChatActivity(state => states.push(state)), old = deferred(), current = deferred();
  const previous = activity.send(() => old.promise);
  activity.dispose();
  let owner;
  const next = activity.send(async operation => { owner = operation; await current.promise; });
  old.resolve();
  await previous;
  assert.equal(activity.owns(owner), true);
  assert.deepEqual(states.at(-1), { busy: true, stopping: false });
  current.resolve();
  await next;
});

test('explicit Knowledge refresh recovers a failed read and later observes a web-uploaded document', async () => {
  const reader = new LatestRead(), view = readView(), requests = [];
  const document = { id, title: 'Uploaded on web', media_type: 'text/plain', embedding_version: 'fixture-mrl256', created_at: '2026-12-02T00:00:00Z' };
  const replies = [new Response(null, { status: 503 }), Response.json({ items: [] }), Response.json({ items: [document] })];
  const client = new Client(async (url, init) => { requests.push([new URL(url).pathname, init.method]); return replies.shift(); }, () => assert.fail('Document refresh must not expire this valid fixture session'));
  client.setCredential({ access_token: `nai_${'a'.repeat(43)}`, expires_at: '2099-01-01T00:00:00Z', user: { id, email: 'native@example.invalid', display_name: 'Synthetic native user' } });
  const refresh = () => {
    view.state.error = null;
    return reader.run(signal => client.json(documentsSchema, `${KNOWLEDGE_DOCUMENTS}?limit=100`, 'GET', undefined, signal), view.observers);
  };
  await refresh();
  assert.equal(view.state.loading, false);
  assert.ok(view.state.error);
  assert.equal(requests.length, 1, 'A failed read is not automatically retried');
  await refresh();
  assert.deepEqual(view.state, { loading: false, value: { items: [] }, error: null });
  await refresh();
  assert.deepEqual(view.state, { loading: false, value: { items: [document] }, error: null });
  assert.deepEqual(requests, Array.from({ length: 3 }, () => ['/api/v1/knowledge/documents', 'GET']));
});

import { canContinue, composerAction, followsLatest, nearLatest } from '../src/screen-state.ts';

test('a shortened answer can be continued only while nothing is under way or unconfirmed', () => {
  const ready = { active: true, busy: false, pending: '' };
  assert.equal(canContinue(ready), true);
  assert.equal(canContinue({ ...ready, busy: true }), false);
  assert.equal(canContinue({ ...ready, active: false }), false);
  assert.equal(canContinue({ ...ready, pending: 'Please continue' }), false, 'the saved conversation could not be read again');
});

test('a guest draft requests sign-in and sending requires a new authenticated action', () => {
  const draft = { guest: true, value: 'Hello', disabled: false, busy: false, stopping: false };
  assert.equal(composerAction(draft), 'authenticate');
  assert.equal(composerAction({ ...draft, guest: false }), 'send');
  assert.equal(composerAction({ ...draft, value: '  ' }), 'disabled');
  assert.equal(composerAction({ ...draft, guest: false, disabled: true }), 'disabled');
});

test('the streaming composer offers stop even though the field is empty', () => {
  const active = { guest: false, value: '', disabled: false, busy: true, stopping: false };
  assert.equal(composerAction(active), 'stop');
  assert.equal(composerAction({ ...active, stopping: true }), 'disabled');
  assert.equal(composerAction({ ...active, busy: false }), 'disabled');
});

test('follow a reply near the end without pulling readers away from earlier messages', () => {
  assert.equal(nearLatest(0, 650, 120), true);
  assert.equal(nearLatest(310, 600, 960), true);
  assert.equal(nearLatest(100, 600, 960), false);
  // following, offset before, offset now, height of the view, height of the content
  assert.equal(followsLatest(true, 300, 300, 600, 1400), true, 'a fast answer grew below the view');
  assert.equal(followsLatest(true, 300, 200, 600, 1400), false, 'the reader scrolled up');
  assert.equal(followsLatest(false, 200, 240, 600, 1400), false, 'reading on does not jump to the end');
  assert.equal(followsLatest(false, 700, 790, 600, 1400), true, 'back at the end');
});
