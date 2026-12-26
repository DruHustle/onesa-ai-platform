import { createContext, useContext, type ReactNode } from 'react';
import { accountInitials } from './account-initials';
import { serviceMessage, t } from './locale';
import { palettes, type Palette } from './palettes';
import { ActivityIndicator, Pressable, StyleSheet, Text, TextInput, View, type TextInputProps } from 'react-native';

export const Theme = createContext<Palette>(palettes.light);
export const useTheme = () => useContext(Theme);
export const layout = StyleSheet.create({
  page: { flex: 1 }, content: { padding: 20, paddingBottom: 40, gap: 18, width: '100%', maxWidth: 960, alignSelf: 'center' },
  screen: { gap: 18 },
  row: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 10 },
  title: { fontSize: 28, fontWeight: '800', lineHeight: 34, letterSpacing: -0.7 },
  subtitle: { fontSize: 18, fontWeight: '700', lineHeight: 25 },
  text: { fontSize: 16, lineHeight: 24 }, small: { fontSize: 14, lineHeight: 20 },
});

export function Copy({ children, muted = false, small = false, strong = false }: { children: ReactNode; muted?: boolean; small?: boolean; strong?: boolean }) {
  const color = useTheme();
  return <Text selectable style={[small ? layout.small : layout.text, { color: muted ? color.muted : color.text }, strong && { fontWeight: '600' }]}>{children}</Text>;
}

export function AccountAvatar({ name }: { name: string }) {
  const color = useTheme();
  return <View accessible={false} accessibilityElementsHidden importantForAccessibility="no-hide-descendants" testID="account-avatar"
    style={{ width: 40, height: 40, flexShrink: 0, borderRadius: 20, backgroundColor: color.accent, justifyContent: 'center', alignItems: 'center' }}>
    <Text style={{ color: color.onAccent, fontSize: 15, fontWeight: '700' }} allowFontScaling={false}>{accountInitials(name)}</Text>
  </View>;
}

export function Heading({ children, level = 1 }: { children: ReactNode; level?: 1 | 2 }) {
  const color = useTheme();
  return <Text accessibilityRole="header" style={[level === 1 ? layout.title : layout.subtitle, { color: color.text }]}>{children}</Text>;
}

/** The top of a workspace page: its name and one line on what it does. */
export function Intro({ title, children }: { title: string; children: string }) {
  return <View style={{ gap: 6 }}><Heading>{title}</Heading><Copy muted>{children}</Copy></View>;
}

export function Panel({ children }: { children: ReactNode }) {
  const color = useTheme();
  return <View style={{ padding: 18, borderRadius: 20, borderWidth: 1, borderColor: color.divider, backgroundColor: color.panel, gap: 14 }}>{children}</View>;
}

export function Button({ children, onPress, disabled = false, secondary = false, selected = false, busy = false, testID }: {
  children: string; onPress: () => void; disabled?: boolean; secondary?: boolean; selected?: boolean; busy?: boolean; testID?: string;
}) {
  const color = useTheme();
  return <Pressable accessibilityRole="button" accessibilityState={{ disabled, busy, ...(selected ? { selected: true } : {}) }} disabled={disabled} onPress={onPress} testID={testID}
    style={({ pressed }) => ({ minHeight: 50, paddingHorizontal: 18, paddingVertical: 12, borderRadius: 16, borderWidth: 1.5,
      borderColor: selected || !secondary ? color.accent : color.soft, backgroundColor: secondary ? color.soft : color.accent,
      opacity: disabled ? 0.5 : pressed ? 0.78 : 1, justifyContent: 'center' })}>
    <Text style={{ fontSize: 16, lineHeight: 22, fontWeight: '700', textAlign: 'center', color: secondary ? color.accent : color.onAccent }}>{children}</Text>
  </Pressable>;
}

/** One line in the menu or in a list: a full-width target with its text at the start. */
export function Row({ children, onPress, disabled = false, selected = false, danger = false, link = false }: {
  children: string; onPress: () => void; disabled?: boolean; selected?: boolean; danger?: boolean; link?: boolean;
}) {
  const color = useTheme();
  return <Pressable accessibilityRole={link ? 'link' : 'button'} accessibilityState={{ disabled, ...(selected ? { selected: true } : {}) }} disabled={disabled} onPress={onPress}
    style={({ pressed }) => ({ minHeight: 50, paddingHorizontal: 14, paddingVertical: 12, borderRadius: 14, justifyContent: 'center',
      backgroundColor: selected || pressed ? color.soft : 'transparent', opacity: disabled ? 0.5 : 1 })}>
    <Text style={{ fontSize: 16, lineHeight: 23, fontWeight: selected ? '700' : '500', color: danger ? color.danger : selected ? color.accent : color.text }}>{children}</Text>
  </Pressable>;
}

export function Toggle({ children, checked, onPress, disabled = false }: { children: string; checked: boolean; onPress: () => void; disabled?: boolean }) {
  const color = useTheme();
  return <Pressable accessibilityRole="checkbox" accessibilityState={{ checked, disabled }} disabled={disabled} onPress={onPress}
    style={({ pressed }) => ({ minHeight: 50, flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 14, paddingVertical: 12, borderRadius: 14, borderWidth: 1.5,
      borderColor: checked ? color.accent : color.border, backgroundColor: checked ? color.soft : 'transparent', opacity: disabled ? 0.5 : pressed ? 0.78 : 1 })}>
    <View style={{ width: 22, height: 22, borderRadius: 6, borderWidth: 2, borderColor: checked ? color.accent : color.border, backgroundColor: checked ? color.accent : 'transparent', alignItems: 'center', justifyContent: 'center' }}>
      {checked && <Text allowFontScaling={false} style={{ color: color.onAccent, fontSize: 14, lineHeight: 17, fontWeight: '800' }}>✓</Text>}
    </View>
    <Text style={{ flex: 1, fontSize: 16, lineHeight: 23, fontWeight: '600', color: color.text }}>{children}</Text>
  </Pressable>;
}

export function Divider() {
  const color = useTheme();
  return <View style={{ height: 1, backgroundColor: color.divider }} />;
}

export function Field({ label, ...props }: TextInputProps & { label: string }) {
  const color = useTheme();
  return <View style={{ gap: 6 }}><Copy strong>{label}</Copy>
    <TextInput {...props} accessibilityLabel={label} placeholderTextColor={color.muted} style={{ minHeight: props.multiline ? 110 : 50, borderWidth: 1, borderColor: color.border, borderRadius: 14, paddingHorizontal: 14, paddingVertical: 12, fontSize: 17, color: color.text, backgroundColor: color.background, textAlignVertical: props.multiline ? 'top' : 'center' }} />
  </View>;
}

export function Notice({ message, error = false }: { message: string; error?: boolean }) {
  const color = useTheme();
  return message ? <Text accessibilityRole={error ? 'alert' : 'text'} accessibilityLiveRegion="polite" style={[layout.text, { color: error ? color.danger : color.muted }]}>{message}</Text> : null;
}

export function Busy({ label = t('Loading…', 'Wird geladen…') }: { label?: string }) {
  const color = useTheme();
  return <View accessibilityLiveRegion="polite" style={layout.row}><ActivityIndicator color={color.accent} /><Copy muted>{label}</Copy></View>;
}

export const failure = (reason: unknown) => reason instanceof Error && !reason.name.startsWith('Zod') ? serviceMessage(reason.message)
  : t('The service returned an unsupported response. Please try again later.', 'Der Dienst hat eine nicht unterstützte Antwort gesendet. Bitte versuchen Sie es später erneut.');
