import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Animated, AppState, FlatList, LayoutAnimation, Platform, RefreshControl, StyleSheet, Text,
  useWindowDimensions, View,
} from 'react-native';
import { Redirect, Stack, useRouter } from 'expo-router';

import { useTheme, type Theme } from '@/theme';
import { space } from '@/theme/tokens';
import { IconArchive, IconBall } from '@/icons';
import {
  BarTitle, Chevron, FabPill, FloatBar, ListMeta,
  Pulse, Skeleton, Tappable, useFloatBarHeight,
} from '@/components/ui';
import * as haptics from '@/feedback/haptics';
import { ScrollEdge } from '@/components/ScrollEdge';
import { useDockHeight } from '@/components/PageDock';
import { Segmented } from '@/components/Segmented';
import { DUR, EASE_OUT } from '@/motion/curves';
import { useReduceMotion } from '@/a11y/motion';
import { LinkDot } from '@/components/LinkDot';
import { LinkSheet } from '@/components/LinkSheet';
import { Notice } from '@/components/Notice';
import { useConnection } from '@/store/connection';
import { BatonError } from '@/api/client';
import type { Agent, Chain, Member } from '@/api/types';
import { dotKind, groupChains } from '@/api/groups';
import { useLocale } from '@/i18n';

const SLIDE_PX = 28;
const AGENT_TABS_ZH = [['all', '全部'], ['claude', 'Claude'], ['codex', 'Codex'], ['antigravity', 'AGY']] as const;
const AGENT_TABS_EN = [['all', 'All'], ['claude', 'Claude'], ['codex', 'Codex'], ['antigravity', 'AGY']] as const;

type FlatListItem =
  | { kind: 'group'; id: string; groupKey: string; name: string; count: number; running: number; open: boolean; divider: boolean }
  | { kind: 'row'; id: string; member: Member; fork: boolean };

function foldMotion(reduceMotion: boolean) {
  if (Platform.OS === 'web' || reduceMotion) return;
  LayoutAnimation.configureNext(LayoutAnimation.create(200, LayoutAnimation.Types.easeInEaseOut, LayoutAnimation.Properties.opacity));
}

export default function ListScreen() {
  const t = useTheme();
  const router = useRouter();
  const ready = useConnection((s) => s.ready);
  const client = useConnection((s) => s.client);
  const probe = useConnection((s) => s.probe);
  const link = useConnection((s) => s.link);

  const [chains, setChains] = useState<Chain[] | null>(null);
  const [agent, setAgent] = useState<Agent | 'all'>('all');
  const slide = useRef(new Animated.Value(0)).current;
  const fade = useRef(new Animated.Value(1)).current;
  const prevAgent = useRef<Agent | 'all'>('all');
  const reduceMotion = useReduceMotion();
  const { isEn, en } = useLocale();
  const tabs = isEn ? AGENT_TABS_EN : AGENT_TABS_ZH;

  useEffect(() => {
    const order = AGENT_TABS_ZH.map(([v]) => v) as (Agent | 'all')[];
    const from = order.indexOf(prevAgent.current);
    const to = order.indexOf(agent);
    prevAgent.current = agent;
    if (from === to || from < 0 || to < 0) return;
    if (!reduceMotion) slide.setValue(to > from ? SLIDE_PX : -SLIDE_PX);
    fade.setValue(0.3);
    Animated.parallel([
      Animated.timing(slide, {
        toValue: 0, duration: DUR.sheet, easing: EASE_OUT, useNativeDriver: true,
      }),
      Animated.timing(fade, {
        toValue: 1, duration: DUR.sheet, easing: EASE_OUT, useNativeDriver: true,
      }),
    ]).start();
  }, [agent, slide, fade, reduceMotion]);

  const [folded, setFolded] = useState<Set<string>>(new Set());
  const [showArchived, setShowArchived] = useState(false);
  const [linkOpen, setLinkOpen] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const dockHeight = useDockHeight();
  const [authed, setAuthed] = useState<boolean | null>(null);
  const barH = useFloatBarHeight();
  const { width: winW } = useWindowDimensions();
  const trackW = Math.max(220, Math.min(winW || 390, t.layout.contentMaxW) - space.pad * 2);

  const load = useCallback(async () => {
    if (!ready) return;
    if (!client) { setAuthed(false); return; }
    try {
      setChains((await client.sessions()).chains);
      setAuthed(true);
    } catch (e) {
      if (e instanceof BatonError && e.status === 401) setAuthed(false);
      else if (authed === null) setAuthed(await probe());
    }
  }, [ready, client, probe, authed]);

  useEffect(() => { load(); }, [client, ready]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const sub = AppState.addEventListener('change', (st) => { if (st === 'active') load(); });
    return () => sub.remove();
  }, [load]);

  const groups = useMemo(
    () => groupChains(chains ?? [], agent, showArchived),
    [chains, agent, showArchived],
  );
  const all = useMemo(() => (chains ?? []).flatMap((c) => c.members), [chains]);
  const total = all.length;
  const archived = all.filter((m) => m.isArchived).length;

  const flatData = useMemo<FlatListItem[]>(() => {
    if (chains === null || total === 0) return [];
    const items: FlatListItem[] = [];
    groups.forEach((g, gi) => {
      const open = !folded.has(g.key);
      items.push({
        kind: 'group',
        id: `grp:${g.key}`,
        groupKey: g.key,
        name: g.name,
        count: g.rows.length,
        running: g.running,
        open,
        divider: gi > 0,
      });
      if (open) {
        for (const { member, fork } of g.rows) {
          items.push({ kind: 'row', id: `row:${member.key}`, member, fork });
        }
      }
    });
    return items;
  }, [chains, total, groups, folded]);

  if (!ready || authed === null) return <View style={{ flex: 1, backgroundColor: t.c.bgTertiary }} />;
  if (!authed) return <Redirect href="/welcome" />;

  const s = styles(t);

  const renderItem = ({ item }: { item: FlatListItem }) => {
    if (item.kind === 'group') {
      return (
        <Animated.View style={{ transform: [{ translateX: slide }], opacity: fade }}>
          {item.divider ? <View style={s.groupDivider} /> : null}
          <Tappable
            style={s.groupHead}
            onPress={() => {
              foldMotion(reduceMotion);
              setFolded((f) => {
                const n = new Set(f);
                if (n.has(item.groupKey)) n.delete(item.groupKey); else n.add(item.groupKey);
                return n;
              });
            }}
            haptic={haptics.select}
            feedback="fill"
            accessibilityRole="button"
            accessibilityState={{ expanded: item.open }}
          >
            <Chevron open={item.open} style={s.chev} />
            <Text style={s.groupName} numberOfLines={1}>{item.name}</Text>
            <View style={[s.groupCountPill, item.running > 0 && { backgroundColor: t.c.accentSoft }]}>
              <Text style={[s.groupN, item.running > 0 && { color: t.c.coral, fontWeight: t.weight.bold }]}>
                {item.count}
              </Text>
            </View>
          </Tappable>
        </Animated.View>
      );
    }
    return (
      <Animated.View style={{ transform: [{ translateX: slide }], opacity: fade }}>
        <Row
          member={item.member}
          fork={item.fork}
          onPress={() => router.push({
            pathname: '/session/[key]',
            params: { key: item.member.key },
          })}
        />
      </Animated.View>
    );
  };

  return (
    <View style={s.screen}>
      <Stack.Screen options={{ headerShown: false }} />

      {link !== 'ok' ? (
        <View style={{ paddingTop: barH + 4, width: '100%', maxWidth: t.layout.contentMaxW, alignSelf: 'center' }}>
          <Notice link={link} onAction={load} />
        </View>
      ) : null}

      <FlatList
        data={flatData}
        keyExtractor={(item) => item.id}
        renderItem={renderItem}
        style={s.scrollView}
        contentContainerStyle={[s.scroll, { paddingTop: link === 'ok' ? barH : 4, paddingBottom: dockHeight + 8 }]}
        windowSize={7}
        maxToRenderPerBatch={15}
        initialNumToRender={20}
        removeClippedSubviews={Platform.OS !== 'web'}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={async () => { setRefreshing(true); await load(); setRefreshing(false); }}
            tintColor={t.c.txTertiary}
          />
        }
        ListHeaderComponent={
          chains !== null && total > 0 ? (
            <View style={s.tabsWrap}>
              <Segmented width={trackW} items={tabs} value={agent} onChange={setAgent} />
            </View>
          ) : null
        }
        ListEmptyComponent={
          chains === null ? (
            <Skeleton />
          ) : total === 0 ? (
            <View style={s.empty}>
              <IconBall size={22} color={t.c.coral} />
              <Text style={s.emptyB}>{isEn ? en('list.emptyTitle') : '还没有会话'}</Text>
              <Text style={s.emptyP}>{isEn ? en('list.emptyBody') : '在电脑上开一个，或在下面新建'}</Text>
            </View>
          ) : (
            <ListMeta style={{ paddingTop: 24 }}>{isEn ? en('list.emptyFiltered') : '没有会话'}</ListMeta>
          )
        }
        ListFooterComponent={
          chains !== null && total > 0 && archived > 0 ? (
            <Tappable
              style={s.archive}
              onPress={() => { foldMotion(reduceMotion); setShowArchived((x) => !x); }}
              haptic={haptics.select}
              feedback="fill"
              accessibilityRole="button"
              accessibilityState={{ selected: showArchived }}
            >
              <IconArchive size={17} color={t.c.txTertiary} />
              <Text style={s.archiveTx}>{isEn ? en('list.archived', { n: archived }) : `已归档 ${archived} 条`}</Text>
              <Chevron open={showArchived} size={13} style={s.chev} />
            </Tappable>
          ) : null
        }
      />

      <ScrollEdge height={barH} />
      <FloatBar
        left={<BarTitle>Baton</BarTitle>}
        right={<FabPill><LinkDot onPress={() => setLinkOpen(true)} /></FabPill>}
      />

      <LinkSheet open={linkOpen} onClose={() => setLinkOpen(false)} />
    </View>
  );
}

function Row({ member: m, fork, onPress }: { member: Member; fork: boolean; onPress: () => void }) {
  const t = useTheme();
  const s = styles(t);
  const { isEn, en } = useLocale();
  const link = useConnection((x) => x.link);
  const kind = dotKind(m, link);
  const dim = m.titleTier > 1;
  const statusLabel = kind === 'running'
    ? (isEn ? en('list.statusRunning') : '运行中')
    : kind === 'waiting'
      ? (isEn ? en('list.statusWaiting') : '等待确认')
      : (isEn ? en('list.statusIdle') : '空闲');

  return (
    <Tappable
      style={s.row}
      onPress={onPress}
      feedback="fill"
      accessibilityRole="button"
      accessibilityLabel={`${m.title}, ${statusLabel}`}
    >
      <View style={s.rowDotSlot}>
        {kind === 'running'
          ? <Pulse style={[s.rowDot, { backgroundColor: t.c.coral }]} />
          : kind === 'waiting'
            ? (
              <View style={s.rowDotWaitRing}>
                <View style={[s.rowDot, { backgroundColor: t.c.txWarning }]} />
              </View>
            )
            : <View style={[s.rowDot, s.rowDotIdle]} />}
      </View>
      <Text style={[s.rowTitle, dim && { color: t.c.txTertiary }]} numberOfLines={1}>
        {m.title}
      </Text>
      {fork ? (
        <View style={s.rowForkPill}>
          <Text style={s.rowFork}>{isEn ? en('list.fork') : '分叉'}</Text>
        </View>
      ) : null}
    </Tappable>
  );
}

const styles = (t: Theme) =>
  StyleSheet.create({
    screen: { flex: 1, backgroundColor: t.c.bgTertiary },
    scrollView: { flex: 1 },
    scroll: {
      paddingBottom: 16,
      width: '100%',
      maxWidth: t.layout.contentMaxW,
      alignSelf: 'center',
    },
    tabsWrap: { paddingHorizontal: t.space.pad, paddingTop: 8, paddingBottom: 8 },
    groupDivider: {
      height: t.hairline,
      backgroundColor: t.c.bdTertiary,
      marginHorizontal: t.space.pad,
      marginTop: 10,
      marginBottom: 4,
    },
    groupHead: {
      flexDirection: 'row', alignItems: 'center', gap: 7,
      marginHorizontal: 8, paddingHorizontal: 10, paddingTop: 10, paddingBottom: 6,
      minHeight: 40, borderRadius: t.radius.lg,
    },
    chev: { width: 12, height: 12, opacity: 0.6 },
    groupName: {
      flex: 1, fontFamily: t.fonts.mono, fontSize: 12, fontWeight: '500',
      letterSpacing: 0.2, color: t.c.txTertiary,
    },
    groupCountPill: {
      minWidth: 22, height: 20, paddingHorizontal: 7, borderRadius: t.radius.full,
      backgroundColor: t.c.bgSecondary, alignItems: 'center', justifyContent: 'center',
    },
    groupN: {
      fontFamily: t.fonts.sans, fontSize: 11.5, color: t.c.txTertiary,
      fontVariant: ['tabular-nums'],
    },
    row: {
      flexDirection: 'row', alignItems: 'center', gap: 10,
      marginHorizontal: 8, paddingHorizontal: 10, paddingVertical: 11,
      minHeight: 48, borderRadius: t.radius.lg,
    },
    rowDotSlot: { width: 18, alignItems: 'center', justifyContent: 'center' },
    rowDot: { width: 8, height: 8, borderRadius: t.radius.full },
    rowDotWaitRing: {
      width: 16, height: 16, borderRadius: t.radius.full,
      backgroundColor: t.c.bgWarning, alignItems: 'center', justifyContent: 'center',
    },
    rowDotIdle: {
      borderWidth: 1.4, borderColor: t.c.txTertiary, opacity: 0.45, backgroundColor: 'transparent',
    },
    rowTitle: {
      flex: 1, fontSize: 15.5, lineHeight: 22, letterSpacing: -0.1,
      color: t.c.txPrimary, fontFamily: t.fonts.sans,
    },
    rowForkPill: {
      paddingHorizontal: 7, paddingVertical: 2, borderRadius: t.radius.full,
      backgroundColor: t.c.bgSecondary,
    },
    rowFork: { fontSize: 11, color: t.c.txTertiary, fontFamily: t.fonts.sans, fontWeight: '500' },
    archive: {
      flexDirection: 'row', alignItems: 'center', gap: 9,
      marginHorizontal: 8, paddingHorizontal: 10, paddingVertical: 13,
      marginTop: 14, minHeight: 46, borderRadius: t.radius.lg,
    },
    archiveTx: { flex: 1, color: t.c.txSecondary, fontSize: t.size.sm, fontFamily: t.fonts.sans },
    empty: { paddingTop: 88, paddingHorizontal: t.space.pad, alignItems: 'center', gap: 6 },
    emptyB: { fontFamily: t.fonts.serif, fontSize: 22, marginTop: 10, color: t.c.txPrimary },
    emptyP: { color: t.c.txTertiary, fontSize: t.size.sm, lineHeight: 24, marginBottom: 20, textAlign: 'center', fontFamily: t.fonts.sans },
  });
