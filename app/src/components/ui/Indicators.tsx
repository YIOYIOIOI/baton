import { useEffect, useRef, useState } from 'react';
import { Animated, Easing, Text, View, type StyleProp, type TextStyle, type ViewStyle } from 'react-native';
import { useTheme } from '@/theme';
import { IconBall, IconRight } from '@/icons';
import { DUR, EASE_IN_OUT, EASE_OUT } from '@/motion/curves';
import { useReduceMotion } from '@/a11y/motion';
import { ui } from './styles';

export function BallSpinner({
  size = 17, color, spinning = true, style,
}: {
  size?: number;
  color?: string;
  spinning?: boolean;
  style?: StyleProp<ViewStyle>;
}) {
  const t = useTheme();
  const v = useRef(new Animated.Value(0)).current;
  const reduceMotion = useReduceMotion();

  useEffect(() => {
    if (!spinning || reduceMotion) { v.setValue(0); return undefined; }
    const loop = Animated.loop(
      Animated.timing(v, {
        toValue: 1, duration: 2400, easing: Easing.linear, useNativeDriver: true,
      }),
    );
    loop.start();
    return () => loop.stop();
  }, [v, spinning, reduceMotion]);

  return (
    <Animated.View
      style={[
        { transform: [{ rotate: v.interpolate({ inputRange: [0, 1], outputRange: ['0deg', '360deg'] }) }] },
        style,
      ]}
      accessibilityRole="progressbar"
      accessibilityLabel={spinning ? '正在处理' : undefined}
    >
      <IconBall size={size} color={color ?? t.c.coral} />
    </Animated.View>
  );
}

export function Pulse({ style }: { style?: StyleProp<ViewStyle> }) {
  const v = useRef(new Animated.Value(0)).current;
  const reduceMotion = useReduceMotion();
  useEffect(() => {
    if (reduceMotion) { v.setValue(0); return undefined; }
    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(v, { toValue: 1, duration: 800, easing: EASE_IN_OUT, useNativeDriver: true }),
        Animated.timing(v, { toValue: 0, duration: 800, easing: EASE_IN_OUT, useNativeDriver: true }),
      ]),
    );
    loop.start();
    return () => loop.stop();
  }, [v, reduceMotion]);

  return (
    <Animated.View
      style={[
        style,
        {
          opacity: v.interpolate({ inputRange: [0, 1], outputRange: [1, 0.3] }),
          transform: [{ scale: v.interpolate({ inputRange: [0, 1], outputRange: [1, 0.68] }) }],
        },
      ]}
    />
  );
}

export const Wordmark = ({ children }: { children: React.ReactNode }) => (
  <Text style={ui(useTheme()).wordmark}>{children}</Text>
);

export const BarTitle = ({ children }: { children: React.ReactNode }) => (
  <Text style={ui(useTheme()).barTitle}>{children}</Text>
);

export const ListMeta = ({ children, style }: { children: React.ReactNode; style?: StyleProp<TextStyle> }) => (
  <Text style={[ui(useTheme()).listMeta, style]}>{children}</Text>
);

export const Hist = ({ children }: { children: React.ReactNode }) => (
  <Text style={ui(useTheme()).hist}>{children}</Text>
);

export function Skeleton({ rows = 6 }: { rows?: number }) {
  const t = useTheme();
  const s = ui(t);
  const reduceMotion = useReduceMotion();
  const v = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    if (reduceMotion) {
      v.setValue(0);
      return;
    }
    const loop = Animated.loop(Animated.sequence([
      Animated.timing(v, { toValue: 1, duration: 700, useNativeDriver: true }),
      Animated.timing(v, { toValue: 0, duration: 700, useNativeDriver: true }),
    ]));
    loop.start();
    return () => loop.stop();
  }, [v, reduceMotion]);
  const op = reduceMotion ? 1 : v.interpolate({ inputRange: [0, 1], outputRange: [1, 0.4] });

  return (
    <>
      {Array.from({ length: rows }, (_, i) => (
        <View key={i} style={s.skelRow}>
          <Animated.View style={[s.skelDot, { opacity: op }]} />
          <View style={{ flex: 1 }}>
            <Animated.View style={[s.skelA, { opacity: op }]} />
            <Animated.View style={[s.skelB, { opacity: op }]} />
          </View>
        </View>
      ))}
    </>
  );
}

export function Chevron({
  open, size = 12, color, style,
}: { open: boolean; size?: number; color?: string; style?: StyleProp<ViewStyle> }) {
  const t = useTheme();
  const reduceMotion = useReduceMotion();
  const [v] = useState(() => new Animated.Value(open ? 1 : 0));
  useEffect(() => {
    if (reduceMotion) { v.setValue(open ? 1 : 0); return undefined; }
    const anim = Animated.timing(v, {
      toValue: open ? 1 : 0, duration: DUR.toggle, easing: EASE_OUT, useNativeDriver: true,
    });
    anim.start();
    return () => anim.stop();
  }, [open, reduceMotion, v]);
  const rotate = v.interpolate({ inputRange: [0, 1], outputRange: ['0deg', '90deg'] });
  return (
    <Animated.View style={[{ width: size, height: size }, style, { transform: [{ rotate }] }]}>
      <IconRight size={size} color={color ?? t.c.txTertiary} />
    </Animated.View>
  );
}
