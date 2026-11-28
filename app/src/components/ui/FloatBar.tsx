import { View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTheme } from '@/theme';
import { IconBack, IconDots, IconMenu } from '@/icons';
import { Glass, GlassGroup, glassCapsules, useGlassPath, useNativeGlass } from '../Glass';
import * as haptics from '@/feedback/haptics';
import { Tappable } from './Tappable';
import { ui } from './styles';

export function useFloatBarHeight() {
  return useSafeAreaInsets().top + 8 + 40 + 8;
}

export function FloatBar({
  onBack, onMenu, left, right,
}: {
  onBack?: () => void; onMenu?: () => void;
  left?: React.ReactNode;
  right?: React.ReactNode;
}) {
  const t = useTheme();
  const s = ui(t);
  const inset = useSafeAreaInsets();
  return (
    <View style={[s.floatBar, { paddingTop: inset.top + 8 }]} pointerEvents="box-none">
      <View style={s.floatBarInner} pointerEvents="box-none">
        {left ?? (
          <Fab
            onPress={onBack ?? onMenu}
            label={onBack ? '返回' : '菜单'}
            icon={onBack
              ? <IconBack size={19} color={t.c.txSecondary} />
              : <IconMenu size={19} color={t.c.txSecondary} />}
          />
        )}
        <View style={{ flex: 1 }} pointerEvents="none" />
        {right}
      </View>
    </View>
  );
}

export function Fab({
  onPress, label, icon,
}: { onPress?: () => void; label: string; icon: React.ReactNode }) {
  const t = useTheme();
  const s = ui(t);
  const path = useGlassPath();
  const native = path === 'native';
  return (
    <Glass radius={999} interactive style={[s.fab, path === 'opaque' && t.shadow]}>
      <Tappable
        onPress={onPress}
        haptic={haptics.tap}
        accessibilityRole="button"
        accessibilityLabel={label}
        feedback={native ? 'none' : 'dim'}
        style={s.fabInner}
      >
        {icon}
      </Tappable>
    </Glass>
  );
}

export function FabPill({ children }: { children: React.ReactNode }) {
  const t = useTheme();
  const s = ui(t);
  const path = useGlassPath();

  if (path === 'native') {
    return <GlassGroup spacing={16} style={s.fabCluster}>{glassCapsules(children, s.fabCapsule)}</GlassGroup>;
  }
  return <Glass radius={999} style={[s.fabPill, path === 'opaque' && t.shadow]}>{children}</Glass>;
}

export function FabPillButton({
  onPress, label, icon,
}: { onPress?: () => void; label: string; icon: React.ReactNode }) {
  const t = useTheme();
  const s = ui(t);
  const native = useNativeGlass();
  return (
    <Tappable
      onPress={onPress}
      haptic={haptics.tap}
      accessibilityRole="button"
      accessibilityLabel={label}
      feedback={native ? 'none' : 'fill'}
      style={native ? s.fabCapsuleInner : s.fabPillBtn}
    >
      {icon}
    </Tappable>
  );
}

export const DotsIcon = () => {
  const t = useTheme();
  return <IconDots size={18} color={t.c.txSecondary} />;
};
