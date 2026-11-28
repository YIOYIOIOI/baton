import { createElement, useSyncExternalStore } from 'react';
import { Platform, Pressable, type PressableProps, type StyleProp, type ViewStyle } from 'react-native';
import { useTheme } from '@/theme';
import { markOverlayTap, wantsOverlay } from '@/feedback/webHaptics';

const WEB_PRESS = Platform.OS === 'web'
  ? ({
    transitionProperty: 'opacity, transform, background-color',
    transitionDuration: '120ms',
    transitionTimingFunction: 'cubic-bezier(0.23, 1, 0.32, 1)',
  } as unknown as ViewStyle)
  : null;

const noSubscribe = () => () => {};

export function useHydrated(): boolean {
  return useSyncExternalStore(noSubscribe, () => true, () => false);
}

function HapticOverlay() {
  const want = useSyncExternalStore(noSubscribe, wantsOverlay, () => false);
  if (Platform.OS !== 'web' || !want) return null;
  return createElement(
    'label',
    {
      'aria-hidden': true,
      'data-haptic-trigger': '',
      onPointerDown: markOverlayTap,
      style: {
        position: 'absolute', inset: 0, touchAction: 'manipulation',
        WebkitTapHighlightColor: 'transparent', cursor: 'inherit',
      },
    },
    createElement('input', {
      type: 'checkbox',
      switch: '',
      tabIndex: -1,
      style: { position: 'absolute', width: 1, height: 1, margin: 0, visibility: 'hidden' },
      onClick: (e: { stopPropagation: () => void }) => e.stopPropagation(),
    }),
  );
}

export function Tappable({
  children, onPress, haptic, feedback = 'dim', style, disabled, ...rest
}: Omit<PressableProps, 'style'> & {
  children?: React.ReactNode;
  haptic?: () => void;
  feedback?: 'dim' | 'fill' | 'none';
  style?: StyleProp<ViewStyle>;
}) {
  const t = useTheme();
  return (
    <Pressable
      {...rest}
      disabled={disabled}
      pressRetentionOffset={12}
      onPress={(e) => {
        if (!disabled) haptic?.();
        onPress?.(e);
      }}
      style={({ pressed }) => [
        style,
        WEB_PRESS,
        disabled && { opacity: 0.35 },
        pressed && !disabled && feedback === 'dim' && { opacity: 0.6, transform: [{ scale: 0.97 }] },
        pressed && !disabled && feedback === 'fill' && { backgroundColor: t.c.bgSecondary },
      ]}
    >
      {children}
      {haptic && !disabled ? <HapticOverlay /> : null}
    </Pressable>
  );
}
