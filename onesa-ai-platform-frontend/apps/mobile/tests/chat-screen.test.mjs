import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import ts from 'typescript';
import * as zod from 'zod';
import * as savedAnswer from '../../../packages/api-client/saved-answer.ts';
import * as sse from '../../../packages/api-client/sse.ts';
import * as client from '../src/client.ts';
import * as locale from '../src/locale.ts';
import * as present from '../src/present.ts';
import * as protocol from '../src/protocol.ts';
import * as screenState from '../src/screen-state.ts';

// The real chat screen and client without a device: the parts of the screen stay plain objects,
// and React is reduced to the three hooks that the screen uses. The service is a fixture.
const { t } = locale;
const compiled = ts.transpileModule(await readFile(new URL('../src/screens.tsx', import.meta.url), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023, jsx: ts.JsxEmit.ReactJSX },
}).outputText;
const named = (known = {}) => new Proxy(known, { get: (_, name) => known[name] ?? name });
const element = (type, props) => ({ type, props });
const parts = node => Array.isArray(node) ? node.flatMap(parts) : node?.props ? [node, ...parts(node.props.children), ...parts(node.props.action)] : [];

function mount(name, props) {
  const slots = [], effects = [];
  let next = 0;
  const slot = start => slots[next++] ??= { value: typeof start === 'function' ? start() : start };
  const modules = {
    react: {
      useState(start) { const state = slot(start); return [state.value, value => { state.value = typeof value === 'function' ? value(state.value) : value; }]; },
      useRef: start => slot(() => ({ current: start })).value,
      useEffect(run, needs) { const last = slot(null); if (!last.value || needs.some((need, i) => need !== last.value[i])) effects.push(run); last.value = needs; },
    },
    'react/jsx-runtime': { jsx: element, jsxs: element, Fragment: 'Fragment' }, 'react-native': named(), 'expo-crypto': {}, zod,
    '../../../packages/api-client/saved-answer': savedAnswer, '../../../packages/api-client/sse': sse, './client.ts': client, './locale.ts': locale,
    './present.ts': present, './protocol.ts': protocol, './screen-state.ts': screenState,
    './ui': named({ layout: {}, failure: reason => reason.message }), './chat-ui': named(),
  };
  const screens = {};
  new Function('require', 'exports', compiled)(path => modules[path] ?? assert.fail(`Unknown import ${path}`), screens);
  return () => { next = 0; const tree = screens[name](props); for (const run of effects.splice(0)) run(); return parts(tree); };
}

const id = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`, at = '2027-01-01T08:00:00Z';
const conversation = { id: id(1), title: 'Plan', selected_model_id: 'default', created_at: at, updated_at: at };
const model = { backend: 'cloudflare', model_identifier: 'fixture', real_inference: true };
const frame = (event, data) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

/** Opens a chat with a shortened answer. Every answer breaks off; the service saves only what a test saves. */
async function openChat() {
  const service = { online: true, signedIn: true, sent: [], saved: [] };
  const save = (role, text, more = {}) => service.saved.push({ id: id(10 + service.saved.length), role, content: { text, ...more }, status: 'completed', sequence: service.saved.length + 1 });
  save('user', 'Plan'); save('assistant', 'First half', { truncated: true });
  const transport = async (url, { method, body }) => {
    if (!service.online) throw new TypeError('offline');
    const path = new URL(url).pathname;
    if (path.endsWith('/chat/completions')) {
      const { content } = JSON.parse(body);
      service.sent.push(content); save('user', content);
      const ending = service.breaks ? '' : frame('message_end', { message_id: id(9), model, metrics: {} });
      if (!service.breaks) save('assistant', 'Second half');
      return new Response(frame('message_start', { conversation_id: conversation.id, run_id: id(8) }) + frame('content_delta', { text: 'Second' }) + ending);
    }
    assert.equal(method, 'GET');
    if (path.endsWith('/models')) return Response.json({ items: [{ id: 'default', name: 'Onesa', ...model }] });
    if (path.endsWith('/conversations')) return Response.json({ items: [conversation], total: 1 });
    return service.signedIn ? Response.json({ conversation, messages: service.saved }) : Response.json({}, { status: 401 });
  };
  const signIn = () => { service.signedIn = props.active = true; props.client.setCredential({ access_token: 'a'.repeat(43), expires_at: '2099-01-01T00:00:00Z', user: { id: id(2), email: 'native@example.invalid', display_name: 'Synthetic' } }); };
  const props = { initialDraft: '', menu: (_, conversations) => conversations, client: new client.Client(transport, () => { props.client.setCredential(null); props.active = false; }) };
  signIn();
  const draw = mount('Chat', props);
  const find = (type, label) => draw().filter(part => part.type === type && (!label || part.props.children === label));
  const until = async ready => { do await new Promise(done => setTimeout(done, 5)); while (!ready()); };
  const row = () => parts(find('Bar')[0].props.menu(after => after?.())).find(part => part.props.children === conversation.title);
  const screen = {
    service, save, signIn,
    settle: () => until(() => !find('Composer')[0].props.busy && !find('Busy').length),
    texts: () => find('Message').map(({ props: { children } }) => children),
    error: () => find('Notice')[0].props.message,
    draft: () => find('Composer')[0].props.value,
    goOn: () => find('Action', t('Continue', 'Fortsetzen'))[0],
    press: async part => { assert.ok(part && !part.props.disabled, 'can be pressed'); part.props.onPress(); await screen.settle(); },
    refresh: () => screen.press(find('Button', t('Refresh', 'Aktualisieren'))[0]),
    ask: async text => { find('Composer')[0].props.change(text); find('Composer')[0].props.submit(); await screen.settle(); },
  };
  await until(row);
  await screen.press(row());
  assert.deepEqual(screen.texts(), ['Plan', 'First half']);
  return screen;
}

for (const late of [true, false])
  test(`an interrupted Continue ${late ? 'shows the answer that was saved late' : 'asks again when nothing was saved'}`, async () => {
    const screen = await openChat(), { service } = screen;
    service.breaks = true;
    await screen.press(screen.goOn());
    assert.equal(screen.goOn().props.disabled, true);
    await screen.refresh(); // The service has not finished yet.
    assert.equal(service.sent.length, 1);
    service.breaks = false;
    if (late) screen.save('assistant', 'Saved late');
    await screen.press(screen.goOn());
    assert.equal(service.sent.length, late ? 1 : 2);
    assert.equal(screen.texts().at(-1), late ? 'Saved late' : 'Second half');
    assert.equal(screen.goOn(), undefined);
    assert.equal(screen.error(), '');
  });

for (const refreshed of ['before', 'without a connection', 'not at all'])
  for (const late of [true, false])
    test(`a question sent again, refreshed ${refreshed}, ${late ? 'shows the answer that was saved late' : 'is asked again when nothing was saved'}`, async () => {
      const screen = await openChat(), { service } = screen;
      service.breaks = true;
      await screen.ask('And the costs?');
      assert.equal(screen.draft(), 'And the costs?');
      service.online = refreshed !== 'without a connection';
      if (refreshed !== 'not at all') await screen.refresh();
      service.online = true; service.breaks = false;
      if (late) screen.save('assistant', 'Saved late');
      await screen.ask(screen.draft());
      assert.deepEqual(service.sent, Array(late ? 1 : 2).fill('And the costs?'));
      assert.equal(screen.texts().at(-1), late ? 'Saved late' : 'Second half');
      assert.equal(screen.draft(), '');
      assert.equal(screen.error(), '');
      // Once it is answered, the same words are a new question.
      await screen.ask('And the costs?');
      assert.equal(service.sent.length, late ? 2 : 3);
    });

test('without a connection nothing is sent twice, and both ways work again afterwards', async () => {
  const screen = await openChat(), { service } = screen;
  service.breaks = true;
  await screen.ask('And the costs?');
  service.online = false;
  for (let press = 1; press <= 2; press++) {
    await screen.ask(screen.draft());
    assert.ok(screen.error());
    assert.equal(screen.draft(), 'And the costs?');
    await screen.refresh();
    assert.ok(screen.error());
  }
  assert.equal(service.sent.length, 1);
  service.online = true; service.breaks = false;
  await screen.refresh();
  await screen.press(screen.goOn());
  assert.deepEqual(service.sent, ['And the costs?', savedAnswer.continueRequest(t('en', 'de'))]);
  await screen.ask(screen.draft());
  assert.equal(service.sent.length, 3);
});

test('after signing in again the message names what was pressed', async () => {
  for (const continuing of [true, false]) {
    const screen = await openChat(), { service } = screen;
    service.signedIn = false; // The session ends before the saved chat is read back.
    if (continuing) await screen.press(screen.goOn()); else await screen.ask('And the costs?');
    assert.equal(screen.error(), '');
    screen.signIn();
    await screen.settle();
    assert.equal(screen.error(), present.refreshFirst(continuing, t));
  }
});
