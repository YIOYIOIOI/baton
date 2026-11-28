import { Platform, StyleSheet, type ViewStyle } from 'react-native';
import type { Theme } from '@/theme';

export const FLOAT_BAR_X = 12;

export const ui = (t: Theme) =>
  StyleSheet.create({
    floatBar: {
      position: 'absolute', top: 0, left: 0, right: 0, zIndex: t.z.floatBar,
      alignItems: 'center',
      paddingHorizontal: FLOAT_BAR_X, paddingBottom: 8,
    },
    floatBarInner: {
      width: '100%', maxWidth: t.layout.contentMaxW,
      flexDirection: 'row', alignItems: 'center',
    },
    fab: {
      width: 40, height: 40, borderRadius: t.radius.full,
      alignItems: 'center', justifyContent: 'center',
    },
    fabInner: {
      width: '100%', height: '100%', alignItems: 'center', justifyContent: 'center',
    },
    fabPill: {
      flexDirection: 'row', alignItems: 'center', gap: 4,
      borderRadius: t.radius.full, padding: 3,
    },
    fabPillBtn: {
      width: 40, height: 40, borderRadius: t.radius.full,
      alignItems: 'center', justifyContent: 'center',
    },
    fabCluster: { flexDirection: 'row', alignItems: 'center', gap: 6 },
    fabCapsule: {
      width: 40, height: 40, borderRadius: t.radius.full,
      alignItems: 'center', justifyContent: 'center',
    },
    fabCapsuleInner: {
      width: '100%', height: '100%', alignItems: 'center', justifyContent: 'center',
    },
    scrim: {
      position: 'absolute', top: 0, left: 0, right: 0, bottom: 0,
      backgroundColor: t.isDark ? 'rgba(0,0,0,0.56)' : 'rgba(20,20,19,0.36)',
      ...(Platform.OS === 'web' ? ({ backdropFilter: 'blur(3px)', WebkitBackdropFilter: 'blur(3px)' } as unknown as ViewStyle) : null),
    },
    scrimHit: { flex: 1 },
    sheetWrap: {
      position: 'absolute', left: 0, right: 0, bottom: 0, maxHeight: '86%',
      alignItems: 'center',
    },
    sheet: {
      width: '100%', maxWidth: t.layout.sheetMaxW,
      borderTopLeftRadius: 26, borderTopRightRadius: 26,
      borderTopWidth: t.hairline, borderLeftWidth: t.hairline, borderRightWidth: t.hairline,
      borderColor: t.isDark ? 'rgba(255,255,255,0.10)' : 'rgba(34,33,31,0.07)',
      paddingHorizontal: t.space.pad, paddingTop: 8, paddingBottom: t.space.pad,
      ...(Platform.OS === 'web' ? ({
        boxShadow: t.isDark
          ? '0 -12px 40px -8px rgba(0,0,0,0.72), inset 0 1px 0 rgba(255,255,255,0.08)'
          : '0 -10px 36px -10px rgba(22,22,28,0.18), inset 0 1px 0 rgba(255,255,255,0.9)',
      } as unknown as ViewStyle) : null),
    },
    sheetFill: { backgroundColor: t.c.bgPrimary },
    sheetNav: { flexDirection: 'row', alignItems: 'center', gap: 4, marginLeft: -8 },
    sheetBack: {
      width: 40, height: 40, borderRadius: t.radius.full, alignItems: 'center', justifyContent: 'center',
    },
    grab: {
      width: 38, height: 4, borderRadius: t.radius.full,
      backgroundColor: t.c.bdSecondary, opacity: 0.45, alignSelf: 'center', marginTop: 4, marginBottom: 12,
    },
    sheetH: {
      marginTop: 16, marginBottom: 4, fontSize: t.size.xs,
      fontWeight: t.weight.bold, color: t.c.txTertiary, fontFamily: t.fonts.sans,
    },
    sheetP: {
      marginTop: 4, fontSize: t.size.sm, lineHeight: 23,
      color: t.c.txSecondary, fontFamily: t.fonts.sans,
    },
    pillDark: {
      flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 7,
      backgroundColor: t.c.bgInverse, borderRadius: t.radius.full,
      paddingHorizontal: 20, paddingVertical: 13, minHeight: t.space.tap,
    },
    pillDarkTx: {
      color: t.c.txInverse, fontSize: t.size.md, fontWeight: t.weight.bold, fontFamily: t.fonts.sans,
    },
    pillGlass: { borderRadius: t.radius.full },
    pillGlassInner: {
      flexGrow: 1, alignSelf: 'stretch',
      flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 7,
      paddingHorizontal: 18, paddingVertical: 10, minHeight: t.space.tap,
    },
    pillGlassTx: {
      color: t.c.txPrimary, fontSize: t.size.sm, fontWeight: t.weight.bold, fontFamily: t.fonts.sans,
      letterSpacing: -0.1,
    },
    pillSelect: {
      flexDirection: 'row', alignItems: 'center', gap: 6,
      backgroundColor: t.isDark ? 'rgba(255,255,255,0.08)' : t.c.bgSecondary,
      borderWidth: t.hairline,
      borderColor: t.isDark ? 'rgba(255,255,255,0.09)' : 'rgba(34,33,31,0.08)',
      borderRadius: t.radius.full,
      paddingHorizontal: 13, paddingVertical: 7, minHeight: 36, minWidth: 0,
    },
    pillSelectTx: { fontSize: t.size.xs, fontWeight: '500', color: t.c.txPrimary, fontFamily: t.fonts.sans },
    pillSelectDim: { fontSize: t.size.xs, color: t.c.txTertiary, fontFamily: t.fonts.sans },
    chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 7, paddingTop: 6, paddingBottom: 2 },
    chip: {
      backgroundColor: t.c.bgPrimary, borderWidth: t.hairline, borderColor: t.c.bdTertiary,
      borderRadius: t.radius.full, paddingHorizontal: 15, paddingVertical: 9,
      minHeight: 38, justifyContent: 'center',
    },
    chipTx: { fontSize: t.size.xs, color: t.c.txPrimary, fontFamily: t.fonts.sans },
    wordmark: {
      fontFamily: t.fonts.serif, fontSize: 26, lineHeight: 30,
      letterSpacing: -0.3, paddingHorizontal: t.space.pad, paddingBottom: 3,
      color: t.c.txPrimary,
    },
    barTitle: {
      fontFamily: t.fonts.serif, fontSize: 24, lineHeight: 40,
      letterSpacing: -0.3, color: t.c.txPrimary, paddingLeft: 6,
    },
    listMeta: {
      paddingHorizontal: t.space.pad, paddingBottom: 4,
      fontSize: t.size.xs, color: t.c.txTertiary, fontFamily: t.fonts.sans,
    },
    hist: {
      textAlign: 'center', color: t.c.txTertiary, fontSize: 12,
      paddingHorizontal: t.space.pad, paddingTop: 6, paddingBottom: 10,
      fontFamily: t.fonts.sans,
    },
    skelRow: { flexDirection: 'row', gap: 8, paddingHorizontal: t.space.pad, paddingVertical: 10 },
    skelDot: {
      width: 7, height: 7, borderRadius: t.radius.full,
      backgroundColor: t.c.bdTertiary, marginTop: 8, marginLeft: 4,
    },
    skelA: { height: 11, width: '64%', borderRadius: 4, backgroundColor: t.c.bdTertiary, marginBottom: 8 },
    skelB: { height: 9, width: '36%', borderRadius: 4, backgroundColor: t.c.bdTertiary },
  });
