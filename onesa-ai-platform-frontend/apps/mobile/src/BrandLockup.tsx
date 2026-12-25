import { Image, Text, View } from 'react-native';

// Onesa product lockup (owner standard 2026-12-11): the AI mark, "onesa", then a small
// "ai platform" on the same baseline. The parts are hidden from assistive technology so the
// lockup is announced once.
export default function BrandLockup({ color, soft, size = 24, heading = false }: {
  color: string; soft: string; size?: number; heading?: boolean;
}) {
  return (
    <View accessible accessibilityRole={heading ? 'header' : 'image'} accessibilityLabel="Onesa AI Platform"
      style={{ flexDirection: 'row', alignItems: 'center', gap: size * 0.3, flexShrink: 1 }}>
      <Image source={require('../assets/mark.png')} accessibilityElementsHidden importantForAccessibility="no-hide-descendants"
        style={{ width: size * 0.75, height: size * 0.75, transform: [{ translateY: size * 0.09 }] }} />
      <Text accessibilityElementsHidden importantForAccessibility="no-hide-descendants"
        maxFontSizeMultiplier={1.25} numberOfLines={1} style={{ flexShrink: 1 }}>
        <Text style={{ color, fontSize: size, fontWeight: '800', letterSpacing: -0.03 * size }}>onesa</Text>
        <Text style={{ color: soft, fontSize: Math.max(12, size * 0.43), fontWeight: '400' }}>{'  '}ai platform</Text>
      </Text>
    </View>
  );
}
