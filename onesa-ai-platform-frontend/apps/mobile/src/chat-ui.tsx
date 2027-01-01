import { composerAction } from './screen-state';
import { useMemo, useRef, useState, type ReactNode } from 'react';
import { Keyboard, Modal, Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import BrandLockup from './BrandLockup';
import { t } from './locale';
import { blocks, type Inline } from './markdown';
import { Copy, layout, useTheme } from './ui';

const styles = StyleSheet.create({
  bar: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 10, minHeight: 56, gap: 8 },
  touch: { minWidth: 50, minHeight: 50, justifyContent: 'center', alignItems: 'center' },
  line: { height: 2, borderRadius: 2, width: 20 },
  welcome: { flexGrow: 1, justifyContent: 'center', paddingVertical: 24, gap: 10 },
  composer: { flexDirection: 'row', alignItems: 'flex-end', borderRadius: 30, borderWidth: 1,
    padding: 5, gap: 6, marginHorizontal: 14, marginVertical: 8 },
  input: { flex: 1, minHeight: 50, maxHeight: 148, paddingHorizontal: 14, paddingVertical: 13,
    fontSize: 17, lineHeight: 24, textAlignVertical: 'center' },
});

/** What follows a choice, such as opening a page, starts once the menu is gone. */
export type CloseMenu = (after?: () => void) => void;

export function Bar({ title, menu, children, visible = true }: {
  title?: string; menu: (close: CloseMenu) => ReactNode; children?: ReactNode; visible?: boolean;
}) {
  const color = useTheme();
  const [open, setOpen] = useState(false);
  const next = useRef<(() => void) | undefined>(undefined);
  const close: CloseMenu = after => {
    setOpen(false);
    // iOS cannot present a page over a menu that is still closing: the page is lost and the app stays blocked.
    if (Platform.OS === 'ios') next.current = after; else after?.();
  };
  function dismissed() { const after = next.current; next.current = undefined; after?.(); }
  return <View style={[styles.bar, { borderBottomWidth: 1, borderBottomColor: color.divider }]}>
    <Pressable accessibilityRole="button" accessibilityLabel={t('Open menu', 'Menü öffnen')} style={styles.touch}
      onPress={() => { Keyboard.dismiss(); setOpen(true); }}>
      <View style={{ gap: 5 }}>
        <View style={[styles.line, { backgroundColor: color.text }]} />
        <View style={[styles.line, { backgroundColor: color.text, width: 14 }]} />
      </View>
    </Pressable>
    <View style={{ flex: 1 }}>{title
      ? <Text accessibilityRole="header" style={{ fontSize: 18, fontWeight: '700', color: color.text }}>{title}</Text>
      : <BrandLockup heading color={color.text} soft={color.accent} />}</View>
    {children}
    {/* A hidden page must not keep its menu: iOS would leave an invisible layer over the page that swallows every touch. */}
    {visible && <Modal visible={open} transparent animationType="fade" onRequestClose={() => close()} onDismiss={dismissed}>
      <View style={{ flex: 1, flexDirection: 'row', backgroundColor: '#0009' }}>
        <SafeAreaView accessibilityViewIsModal style={{ width: '86%', maxWidth: 380, backgroundColor: color.panel }}>
          <View style={[styles.bar, { paddingLeft: 24 }]}>
            <View style={{ flex: 1 }}><BrandLockup color={color.text} soft={color.accent} /></View>
            <Action label={t('Close menu', 'Menü schließen')} onPress={() => close()}>×</Action>
          </View>
          <ScrollView contentContainerStyle={{ paddingHorizontal: 10, paddingTop: 6, paddingBottom: 24, gap: 12 }}>{menu(close)}</ScrollView>
        </SafeAreaView>
        <Pressable accessible={false} style={layout.page} onPress={() => close()} />
      </View>
    </Modal>}
  </View>;
}

export function Action({ label, children, onPress, disabled = false }: {
  label: string; children: string; onPress: () => void; disabled?: boolean;
}) {
  const color = useTheme(), symbol = children.length === 1;
  return <Pressable accessibilityLabel={label} accessibilityRole="button" disabled={disabled}
    accessibilityState={{ disabled }} style={({ pressed }) => [styles.touch, !symbol && { paddingHorizontal: 8 }, pressed && { opacity: 0.6 }]} onPress={onPress}>
    <Text allowFontScaling={!symbol} style={{ fontSize: symbol ? 30 : 16, fontWeight: symbol ? '400' : '700', color: disabled ? color.muted : symbol ? color.text : color.accent }}>{children}</Text>
  </Pressable>;
}

const suggestions = () => [
  t('Explain a complex idea simply', 'Eine komplexe Idee einfach erklären'),
  t('Help me plan my next project', 'Mein nächstes Projekt planen'),
  t('Review a piece of code', 'Ein Stück Code prüfen'),
  t('Explore a new perspective', 'Eine neue Perspektive entdecken'),
];

/** The empty conversation. A suggestion only fills the message field; the person still sends it. */
export function Welcome({ choose }: { choose: (text: string) => void }) {
  const color = useTheme();
  return <View style={styles.welcome}>
    <Text accessibilityRole="header" maxFontSizeMultiplier={1.6} style={{ fontSize: 34, lineHeight: 38, letterSpacing: -1.1, fontWeight: '800', color: color.text }}>
      {t('Great ideas start with questions.', 'Große Ideen beginnen mit Fragen.')}</Text>
    <Copy muted>{t('Ask anything, or start with one of these.', 'Fragen Sie einfach los, oder beginnen Sie hiermit.')}</Copy>
    <View style={{ gap: 10, marginTop: 10 }}>
      {suggestions().map(text => <Pressable key={text} accessibilityRole="button" onPress={() => choose(text)}
        style={({ pressed }) => ({ minHeight: 50, justifyContent: 'center', paddingHorizontal: 16, paddingVertical: 12, borderRadius: 16, borderWidth: 1,
          borderColor: color.divider, backgroundColor: pressed ? color.soft : color.panel })}>
        <Text style={{ fontSize: 16, lineHeight: 23, fontWeight: '500', color: color.text }}>{text}</Text>
      </Pressable>)}
    </View>
  </View>;
}

const mono = Platform.select({ ios: 'Menlo', default: 'monospace' });

function Rich({ parts, bold = false }: { parts: Inline[]; bold?: boolean }) {
  const color = useTheme();
  return parts.map((part, i) => <Text key={i} style={[
    (part.bold || bold) && { fontWeight: '700' }, part.italic && { fontStyle: 'italic' },
    part.code && { fontFamily: mono, fontSize: 15, backgroundColor: color.soft },
  ]}>{part.text}</Text>);
}

function Answer({ children }: { children: string }) {
  const color = useTheme(), parsed = useMemo(() => blocks(children), [children]);
  const text = { fontSize: 17, lineHeight: 26, color: color.text };
  return <View style={{ gap: 12 }}>{parsed.map((block, i) => {
    if (block.kind === 'code') return <ScrollView key={i} horizontal style={{ borderRadius: 14, backgroundColor: color.soft }} contentContainerStyle={{ padding: 14 }}>
      <Text selectable style={{ fontFamily: mono, fontSize: 14, lineHeight: 21, color: color.text }}>{block.code}</Text>
    </ScrollView>;
    if (block.kind === 'table') return <View key={i} style={{ borderWidth: 1, borderColor: color.divider, borderRadius: 14, overflow: 'hidden' }}>
      {block.rows.map((row, r) => <View key={r} style={{ flexDirection: 'row', backgroundColor: r ? 'transparent' : color.soft, borderTopWidth: r ? 1 : 0, borderTopColor: color.divider }}>
        {row.map((cell, c) => <Text key={c} selectable style={[layout.text, { flex: 1, color: color.text, paddingHorizontal: 10, paddingVertical: 9 }]}><Rich parts={cell} bold={!r} /></Text>)}
      </View>)}
    </View>;
    if (block.kind === 'item') return <View key={i} style={{ flexDirection: 'row', gap: 8, paddingLeft: block.depth * 16, marginTop: parsed[i - 1]?.kind === 'item' ? -6 : 0 }}>
      <Text style={[text, { minWidth: 20, color: color.muted }]}>{block.marker}</Text>
      <Text selectable style={[text, { flex: 1 }]}><Rich parts={block.text} /></Text>
    </View>;
    return block.kind === 'heading'
      ? <Text key={i} selectable accessibilityRole="header" style={[text, { fontSize: 19 }]}><Rich parts={block.text} bold /></Text>
      : <Text key={i} selectable style={text}><Rich parts={block.text} /></Text>;
  })}</View>;
}

export function Message({ mine, children, status, action }: { mine: boolean; children: string; status?: string; action?: ReactNode }) {
  const color = useTheme();
  if (mine) return <View style={{ alignSelf: 'flex-end', maxWidth: '86%', borderRadius: 22, paddingVertical: 11, paddingHorizontal: 16, backgroundColor: color.soft }}>
    <Text selectable accessibilityLabel={`${t('You', 'Sie')}, ${children}`} style={{ fontSize: 17, lineHeight: 25, color: color.text }}>{children}</Text>
    {!!status && <Copy small muted>{status}</Copy>}
  </View>;
  return <View style={{ gap: 6 }}>
    <Text style={{ fontSize: 14, lineHeight: 20, fontWeight: '700', color: color.accent }}>Onesa AI</Text>
    <Answer>{children}</Answer>
    {!!status && <View style={layout.row}><Copy small muted>{status}</Copy>{action}</View>}
  </View>;
}

export function Composer({ value, change, submit, stop, disabled, busy = false, stopping = false, guest = false, limit = 32000, focus = false }: {
  value: string; change: (value: string) => void; submit: () => void; stop?: () => void; disabled: boolean;
  busy?: boolean; stopping?: boolean; guest?: boolean; limit?: number; focus?: boolean;
}) {
  const color = useTheme();
  const action = composerAction({ value, guest, disabled, busy, stopping });
  const blocked = action === 'disabled', label = t('Message Onesa AI', 'Nachricht an Onesa AI');
  return <View style={[styles.composer, { backgroundColor: color.panel, borderColor: color.border }]}>
    <TextInput accessibilityLabel={label} placeholder={label} placeholderTextColor={color.muted}
      autoFocus={focus} multiline maxLength={limit} editable={!busy && !disabled} value={value} onChangeText={change}
      style={[styles.input, { color: color.text }]} />
    <Pressable accessibilityRole="button" accessibilityState={{ disabled: blocked }}
      accessibilityLabel={busy ? t('Stop response', 'Antwort stoppen') : guest ? t('Sign in to continue', 'Anmelden, um fortzufahren') : t('Send message', 'Nachricht senden')}
      disabled={blocked} onPress={blocked ? undefined : action === 'stop' ? stop : submit} style={({ pressed }) => [styles.touch, { borderRadius: 25,
        backgroundColor: blocked ? color.divider : color.accent }, pressed && { opacity: 0.8 }]}>
      {busy ? <View style={{ width: 16, height: 16, borderRadius: 3, backgroundColor: blocked ? color.muted : color.onAccent }} />
        : <Text allowFontScaling={false} style={{ fontSize: 26, lineHeight: 31, color: blocked ? color.muted : color.onAccent }}>↑</Text>}
    </Pressable>
  </View>;
}
