import { Text, View, type StyleProp, type ViewStyle } from 'react-native';
import { useTheme } from '@/theme';
import { IconRight } from '@/icons';
import { Glass, useGlassPath } from '../Glass';
import * as haptics from '@/feedback/haptics';
import { Tappable } from './Tappable';
import { ui } from './styles';

export function PillDark({
  label, icon, onPress, disabled, style, haptic = haptics.tap,
}: {
  label: string; icon?: React.ReactNode; onPress?: () => void;
  disabled?: boolean; style?: StyleProp<ViewStyle>;
  haptic?: () => void;
}) {
  const t = useTheme();
  const s = ui(t);
  return (
    <Tappable
      onPress={onPress}
      disabled={disabled}
      haptic={haptic}
      accessibilityRole="button"
      style={[s.pillDark, style]}
    >
      {icon}
      <Text style={s.pillDarkTx}>{label}</Text>
    </Tappable>
  );
}

export function PillGlass({
  label, icon, onPress, style,
}: {
  label: string; icon?: React.ReactNode;
  onPress?: () => void; style?: StyleProp<ViewStyle>;
}) {
  const t = useTheme();
  const s = ui(t);
  const path = useGlassPath();
  const native = path === 'native';
  return (
    <Glass radius={999} interactive style={[s.pillGlass, path === 'opaque' && t.shadow, style]}>
      <Tappable
        onPress={onPress}
        haptic={haptics.tap}
        feedback={native ? 'none' : 'dim'}
        accessibilityRole="button"
        style={s.pillGlassInner}
      >
        {icon}
        <Text style={s.pillGlassTx}>{label}</Text>
      </Tappable>
    </Glass>
  );
}

const IconDown12 = () => {
  const t = useTheme();
  return <IconRight size={12} color={t.c.txTertiary} strokeWidth={2.4} />;
};

export function PillSelect({
  label, dim, mono, onPress, style,
}: {
  label: string; dim?: string; mono?: boolean;
  onPress?: () => void; style?: StyleProp<ViewStyle>;
}) {
  const t = useTheme();
  const s = ui(t);
  return (
    <Tappable onPress={onPress} haptic={haptics.select} accessibilityRole="button" style={[s.pillSelect, style]}>
      <Text style={[s.pillSelectTx, mono && { fontFamily: t.fonts.mono, fontSize: 12 }]} numberOfLines={1}>
        {label}
      </Text>
      {dim ? <Text style={s.pillSelectDim}>{dim}</Text> : null}
      <IconDown12 />
    </Tappable>
  );
}

export function Chip({
  label, on, onPress,
}: { label: string; on?: boolean; onPress?: () => void }) {
  const t = useTheme();
  const s = ui(t);
  return (
    <Tappable
      onPress={onPress}
      haptic={haptics.select}
      accessibilityRole="button"
      accessibilityState={{ selected: !!on }}
      style={[s.chip, on && { backgroundColor: t.c.bgInverse, borderColor: 'transparent' }]}
    >
      <Text style={[s.chipTx, on && { color: t.c.txInverse, fontWeight: t.weight.bold }]}>{label}</Text>
    </Tappable>
  );
}

export const Chips = ({ children }: { children: React.ReactNode }) => (
  <View style={ui(useTheme()).chips}>{children}</View>
);
