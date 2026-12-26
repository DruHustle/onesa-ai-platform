import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { DELETE_ACCOUNT, privacyURL, SECURITY } from '../src/links.ts';
import { opening, palettes } from '../src/palettes.ts';
import { REGISTERED, registerWithOnesa } from '../src/registration.ts';

const read = path => readFile(new URL(path, import.meta.url), 'utf8');

test('registration opens the fixed Onesa entry for each platform and audience', async () => {
  for (const platform of ['ios', 'android']) for (const audience of ['user', 'admin']) {
    assert.equal(await registerWithOnesa(async (address, callback) => {
      const url = new URL(address);
      assert.equal(url.origin + url.pathname, 'https://account.onesa.eu/register');
      assert.deepEqual(Object.fromEntries(url.searchParams), { audience, product: 'ai', platform });
      assert.equal(callback, 'onesaai://account/registered');
      return { type: 'success', url: callback };
    }, platform, audience), true);
  }
});

test('a dismissed or unrelated registration return never continues to sign-in', async () => {
  assert.equal(await registerWithOnesa(async () => ({ type: 'cancel' }), 'ios', 'user'), false);
  for (const url of ['other://account/registered', `${REGISTERED}?code=x`, undefined]) {
    await assert.rejects(registerWithOnesa(async () => ({ type: 'success', url }), 'android', 'admin'), /did not return/);
  }
  await assert.rejects(registerWithOnesa(async () => assert.fail('must not open'), 'web', 'user'), /Unsupported/);
});

test('account links are fixed Onesa pages without parameters', () => {
  assert.deepEqual([SECURITY, DELETE_ACCOUNT, privacyURL(false), privacyURL(true)], [
    'https://portal.onesa.eu/account/security', 'https://portal.onesa.eu/account/delete',
    'https://onesa.eu/en/privacy', 'https://onesa.eu/de/privacy',
  ]);
});

test('the opening offers every signed-out action and never replaces an open workspace', async () => {
  const app = await read('../App.tsx');
  const start = app.indexOf('return <Opening '), screen = app.slice(start, app.indexOf('</Opening>;', start));
  assert.match(app, /if \(!credential && !owner && !composing\) return <Opening /);
  for (const action of ['connect()', "register('user')", "register('admin')", 'setDrafting(true)', 'browse(SECURITY)', 'browse(DELETE_ACCOUNT)', 'browse(ORIGIN)', 'browse(PRIVACY)']) {
    assert.ok(screen.includes(action), action);
  }
  assert.ok(screen.includes('AI can make mistakes. Check important information.'));
  assert.ok(screen.includes('KI kann Fehler machen. Prüfen Sie wichtige Informationen.'));
});

test('the chat is the first screen only where the service offers it without an account', async () => {
  const app = await read('../App.tsx'), chat = await read('../src/guest.tsx');
  assert.match(app, /if \(!enabled \|\| !mounted\.current\) return;\s+setGuest\(.*\);\s+if \(!late\) setDrafting\(true\);/);
  assert.match(app, /setCredential\(saved\); return; \} \}\s+if \(sessionEnded\(\)/, 'a saved session opens the workspace');
  assert.match(app, /const answer = api\.json\(guestSchema, '\/guest'\)\.then[\s\S]*?if \(!late\) setDrafting\(true\);[\s\S]*?Promise\.race\(\[answer,/, 'a slow answer still offers the chat');
  assert.match(app, /setError\(t\('Your session has ended\. Sign in to see your chats\.'.*\s+await offerGuestChat\(\); \}\s+catch [\s\S]{0,500}?\n      await offerGuestChat\(\);\n    \}/, 'a session that ran out says so');
  assert.match(app, /\{!owner && guest \? <GuestChat /);
  assert.ok(chat.includes('This chat is not saved.') && chat.includes('Dieser Chat wird nicht gespeichert.'));
  assert.doesNotMatch(chat, /SecureStore|AsyncStorage|FileSystem/);
});

test('the brand lockup stays on one line at large system text', async () => {
  const lockup = await read('../src/BrandLockup.tsx');
  assert.match(lockup, /maxFontSizeMultiplier=\{1\.25\} numberOfLines=\{1\}/);
  assert.match(lockup, /accessibilityLabel="Onesa AI"/);
});

function contrast(a, b) {
  const [x, y] = [a, b].map(hex => [1, 3, 5].map(at => parseInt(hex.slice(at, at + 2), 16) / 255)
    .map(value => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4)
    .reduce((sum, value, i) => sum + value * [0.2126, 0.7152, 0.0722][i], 0)).sort((m, n) => n - m);
  return (x + 0.05) / (y + 0.05);
}

test('text and control colours keep their contrast in both appearances', () => {
  for (const [name, color] of Object.entries(palettes)) {
    for (const surface of ['background', 'panel', 'soft']) for (const ink of ['text', 'muted', 'accent', 'danger']) {
      assert.ok(contrast(color[ink], color[surface]) >= 4.5, `${name} ${ink} on ${surface}: ${contrast(color[ink], color[surface]).toFixed(2)}`);
    }
    assert.ok(contrast(color.onAccent, color.accent) >= 4.5, `${name} button text`);
    for (const surface of ['background', 'panel']) assert.ok(contrast(color.border, color[surface]) >= 3, `${name} control border on ${surface}: ${contrast(color.border, color[surface]).toFixed(2)}`);
  }
  for (const ink of ['text', 'soft', 'accent']) assert.ok(contrast(opening[ink], opening.ink) >= 7, `opening ${ink}`);
  assert.ok(contrast(opening.onAccent, opening.accent) >= 7, 'opening button text');
});

test('a page opens after the iPhone menu is gone, and the keyboard never hides the message box', async () => {
  const app = await read('../App.tsx'), ui = await read('../src/chat-ui.tsx');
  assert.match(ui, /\{visible && <Modal visible=\{open\}.*onDismiss=\{dismissed\}/);
  assert.doesNotMatch(app, /close\(\); (void )?(browse|connect|register)\(/);
  assert.match(app, /<KeyboardAvoidingView style=\{layout\.page\} behavior="padding">/);
});
