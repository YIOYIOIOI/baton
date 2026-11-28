import { useEffect, useRef, useState } from 'react';
import { Animated, Dimensions, Modal, Platform, Pressable, ScrollView, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTheme } from '@/theme';
import { IconBack } from '@/icons';
import * as haptics from '@/feedback/haptics';
import { EASE_OUT, EASE_SHEET } from '@/motion/curves';
import { useReduceMotion } from '@/a11y/motion';
import { Tappable } from './Tappable';
import { PillDark } from './Controls';
import { ui } from './styles';

const SCREEN_H = Dimensions.get('window').height;

export function SheetH({ children }: { children: React.ReactNode }) {
  return <Text style={ui(useTheme()).sheetH}>{children}</Text>;
}

export function SheetP({ children }: { children: React.ReactNode }) {
  return <Text style={ui(useTheme()).sheetP}>{children}</Text>;
}

export function Sheet({
  open, onClose, onClosed, title, children, footer = null, onBack,
}: {
  open: boolean;
  onClose: () => void;
  onClosed?: () => void;
  title?: string;
  children: React.ReactNode;
  onBack?: () => void;
  footer?: string | null;
}) {
  const t = useTheme();
  const s = ui(t);
  const inset = useSafeAreaInsets();
  const [mounted, setMounted] = useState(open);
  const [height, setHeight] = useState(0);
  const v = useRef(new Animated.Value(0)).current;
  const reduceMotion = useReduceMotion();

  useEffect(() => { if (open) setMounted(true); }, [open]);

  const onClosedRef = useRef(onClosed);
  onClosedRef.current = onClosed;
  const wasOpen = useRef(false);
  useEffect(() => { if (open) wasOpen.current = true; }, [open]);
  useEffect(() => {
    if (mounted || !wasOpen.current) return;
    wasOpen.current = false;
    onClosedRef.current?.();
  }, [mounted]);

  useEffect(() => {
    if (!mounted) return undefined;
    const anim = Animated.timing(v, {
      toValue: open ? 1 : 0,
      duration: reduceMotion ? 120 : (open ? 280 : 200),
      easing: open ? EASE_SHEET : EASE_OUT,
      useNativeDriver: true,
    });
    anim.start(({ finished }) => { if (finished && !open) setMounted(false); });
    return () => anim.stop();
  }, [open, mounted, v, reduceMotion]);

  if (!mounted) return null;

  return (
    <Modal visible transparent animationType="none" onRequestClose={onClose} statusBarTranslucent>
      <Animated.View style={[s.scrim, { opacity: v }]}>
        <Pressable style={s.scrimHit} onPress={onClose} accessibilityLabel="关闭" />
      </Animated.View>

      <Animated.View
        pointerEvents="box-none"
        onLayout={(e) => {
          const h = Math.round(e.nativeEvent.layout.height);
          setHeight((prev) => (prev === h ? prev : h));
        }}
        style={[
          s.sheetWrap,
          {
            transform: [{
              translateY: v.interpolate({
                inputRange: [0, 1],
                outputRange: [height || SCREEN_H, 0],
              }),
            }],
          },
        ]}
      >
        <View style={[s.sheet, s.sheetFill, { paddingBottom: t.space.pad + inset.bottom }]}>
          <View style={s.grab} />
          <ScrollView
            style={Platform.OS === 'web' ? ({ overscrollBehavior: 'contain' } as never) : undefined}
            contentContainerStyle={{ paddingBottom: 4 }}
          >
            {onBack ? (
              <View style={s.sheetNav}>
                <Tappable
                  style={s.sheetBack}
                  feedback="dim"
                  haptic={haptics.tap}
                  onPress={onBack}
                  accessibilityRole="button"
                  accessibilityLabel="返回"
                >
                  <IconBack size={20} color={t.c.txSecondary} />
                </Tappable>
                {title ? <SheetH>{title}</SheetH> : null}
              </View>
            ) : (title ? <SheetH>{title}</SheetH> : null)}
            {children}
          </ScrollView>
          {footer ? <PillDark label={footer} onPress={onClose} style={{ marginTop: 18 }} /> : null}
        </View>
      </Animated.View>
    </Modal>
  );
}
