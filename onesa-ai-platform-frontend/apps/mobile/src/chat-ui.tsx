import { composerAction } from './screen-state';
import { useState, type ReactNode } from 'react';
import { Keyboard, Modal, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { Copy, layout, useTheme } from './ui';

const styles = StyleSheet.create({
  bar: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 10, minHeight: 54, gap: 8 },
  touch: { minWidth: 46, minHeight: 46, justifyContent: 'center', alignItems: 'center' },
  line: { height: 2, borderRadius: 2, width: 20 },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 20 },
  composer: { flexDirection: 'row', alignItems: 'flex-end', borderRadius: 27, borderWidth: 1,
    padding: 5, gap: 6, marginHorizontal: 14, marginVertical: 8 },
  input: { flex: 1, minHeight: 46, maxHeight: 148, paddingHorizontal: 13, paddingVertical: 11,
    fontSize: 17, lineHeight: 24, textAlignVertical: 'center' },
});

export function Bar({ title, menu, children, visible = true }: {
  title: string; menu: (close: () => void) => ReactNode; children?: ReactNode; visible?: boolean;
}) {
  const color = useTheme();
  const [open, setOpen] = useState(false);
  function close() { setOpen(false); }
  return <View style={styles.bar}>
    <Pressable accessibilityRole="button" accessibilityLabel="Open menu" style={styles.touch}
      onPress={() => { Keyboard.dismiss(); setOpen(true); }}>
      <View style={{ gap: 5 }}>
        <View style={[styles.line, { backgroundColor: color.text }]} />
        <View style={[styles.line, { backgroundColor: color.text, width: 14 }]} />
      </View>
    </Pressable>
    <Text accessibilityRole="header" style={{ flex: 1, fontSize: 18, fontWeight: '600', color: color.text }}>{title}</Text>
    {children}
    {open && visible && <Modal transparent animationType="fade" onRequestClose={close}>
      <View style={{ flex: 1, flexDirection: 'row', backgroundColor: '#0006' }}>
        <SafeAreaView style={{ width: '86%', maxWidth: 380, backgroundColor: color.panel }}>
          <View style={styles.bar}>
            <Text style={{ flex: 1, color: color.text, fontWeight: '700', fontSize: 18, paddingLeft: 10 }}>Onesa AI</Text>
            <Action label="Close menu" onPress={close}>×</Action>
          </View>
          <ScrollView contentContainerStyle={{ paddingHorizontal: 18, paddingBottom: 20, gap: 14 }}>{menu(close)}</ScrollView>
        </SafeAreaView>
        <Pressable accessible={false} style={layout.page} onPress={close} />
      </View>
    </Modal>}
  </View>;
}

export function Action({ label, children, onPress, disabled = false }: {
  label: string; children: string; onPress: () => void; disabled?: boolean;
}) {
  const color = useTheme();
  return <Pressable accessibilityLabel={label} accessibilityRole="button" disabled={disabled}
    accessibilityState={{ disabled }} style={styles.touch} onPress={onPress}>
    <Text style={{ fontSize: children.length === 1 ? 30 : 16, fontWeight: '500', color: disabled ? color.muted : color.text }}>{children}</Text>
  </Pressable>;
}

export function Welcome() {
  const color = useTheme();
  return <View style={styles.center}>
    <Text accessibilityRole="header" style={{ fontSize: 28, lineHeight: 36, letterSpacing: -0.7,
      textAlign: 'center', fontWeight: '600', color: color.text }}>What can I help with?</Text>
  </View>;
}

export function Message({ mine, children, status }: { mine: boolean; children: string; status?: string }) {
  const color = useTheme();
  return <View style={mine ? { alignSelf: 'flex-end', maxWidth: '86%', borderRadius: 22,
    paddingVertical: 10, paddingHorizontal: 16, backgroundColor: color.soft } : { gap: 4 }}>
    <Text selectable accessibilityLabel={(mine ? 'You' : 'Onesa AI') + ', ' + children}
      style={{ fontSize: 17, lineHeight: 26, color: color.text }}>{children}</Text>
    {status && status !== 'completed' && <Copy small muted>{status}</Copy>}
  </View>;
}

export function Composer({ value, change, submit, stop, disabled, busy = false, stopping = false, guest = false }: {
  value: string; change: (value: string) => void; submit: () => void; stop?: () => void; disabled: boolean;
  busy?: boolean; stopping?: boolean; guest?: boolean;
}) {
  const color = useTheme();
  const action = composerAction({ value, guest, disabled, busy, stopping });
  const blocked = action === 'disabled';
  return <View style={[styles.composer, { backgroundColor: color.panel, borderColor: color.border }]}>
    <TextInput accessibilityLabel="Message Onesa AI" placeholder="Message Onesa AI" placeholderTextColor={color.muted}
      multiline maxLength={32000} editable={!busy && !disabled} value={value} onChangeText={change}
      style={[styles.input, { color: color.text }]} />
    <Pressable accessibilityRole="button" accessibilityState={{ disabled: blocked }}
      accessibilityLabel={busy ? 'Stop response' : guest ? 'Sign in to continue' : 'Send message'}
      disabled={blocked} onPress={blocked ? undefined : action === 'stop' ? stop : submit} style={[styles.touch, { borderRadius: 23,
        backgroundColor: blocked ? color.border : color.text }]}>
      {busy ? <View style={{ width: 15, height: 15, borderRadius: 3, backgroundColor: color.background }} />
        : <Text allowFontScaling={false} style={{ fontSize: 26, lineHeight: 31, color: color.background }}>↑</Text>}
    </Pressable>
  </View>;
}
