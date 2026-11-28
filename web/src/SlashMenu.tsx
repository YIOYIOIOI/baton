import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from 'react';
import { api, type Agent, type SlashCommand, type SlashList } from './api';
import { useAgentCapability } from './capabilities';
import {
  commandIcon,
  joinCommandDraft,
  mentionMarksFor,
  splitLeadingCommands,
  stripToken,
  tokenAt,
  type SlashChip,
  type SlashGroup,
  type SlashIconName,
} from './slash';
import './slash.css';

/**
 * 输入框里打 `/` 弹出来的命令菜单与胶囊芯片。
 *
 * - 哪里弹：光标所在那个词以 `/` 开头、前面是行首或空格（Codex 另认 `$`）。见 slash.ts
 * - 选中后：按 Tab / 回车 / 点击，把命令转为带语义图标的胶囊芯片（悬停显示说明气泡），
 *   外层草稿仍保持纯文本 `/命令 正文`（Codex 为 `$技能 正文`），发送与恢复路径零改动。
 * - 列什么：这个会话的 agent 在这个目录下真能用的（服务端 src/agent/commands.js）。
 */

const memo = new Map<string, SlashList>();
const GROUP: Record<SlashCommand['group'], string> = { builtin: '命令', skill: '技能', plugin: '插件' };
const headOf = (c: SlashCommand) => (c.common ? '常用' : GROUP[c.group]);

const ICON_PATHS: Record<SlashIconName, ReactNode> = {
  timer: (
    <>
      <path d="M6.4 1.8h3.2M8 1.8v1.7" />
      <circle cx="8" cy="9.1" r="4.9" />
      <path d="M8 9.1V6.5M8 9.1l1.8 1.1" />
    </>
  ),
  compress: <path d="M3 6h3.5V2.5M3 10h3.5v3.5M13 6H9.5V2.5M13 10H9.5v3.5" />,
  gauge: (
    <>
      <path d="M2.6 11.6a5.6 5.6 0 1 1 10.8 0M8 9.6 10.6 6" />
      <circle cx="8" cy="9.8" r="0.9" fill="currentColor" stroke="none" />
    </>
  ),
  refresh: <path d="M13 8a5 5 0 1 1-1.3-3.4M13 2.8v2.6h-2.6" />,
  list: <path d="M3 4.5h1.2M6.5 4.5h6.5M3 8h1.2M6.5 8h6.5M3 11.5h1.2M6.5 11.5h6.5" />,
  clock: (
    <>
      <circle cx="8" cy="8" r="5.4" />
      <path d="M8 5v3.2l2.1 1.2" />
    </>
  ),
  shield: (
    <>
      <path d="M8 2.2 13 4.2v3.6c0 3-2.1 5.1-5 6-2.9-.9-5-3-5-6V4.2L8 2.2Z" />
      <path d="m6 8.1 1.4 1.4 2.8-2.9" />
    </>
  ),
  spark: <path d="M8 2.2 9.4 6.6 13.8 8 9.4 9.4 8 13.8 6.6 9.4 2.2 8 6.6 6.6 8 2.2Z" />,
  globe: (
    <>
      <circle cx="8" cy="8" r="5.4" />
      <path d="M2.7 8h10.6M8 2.6c1.6 1.5 2.4 3.3 2.4 5.4s-.8 3.9-2.4 5.4C6.4 11.9 5.6 10.1 5.6 8s.8-3.9 2.4-5.4Z" />
    </>
  ),
  sliders: (
    <>
      <path d="M2.5 4.5h11M2.5 8h11M2.5 11.5h11" />
      <circle cx="5.5" cy="4.5" r="1.35" fill="var(--bg-raised)" />
      <circle cx="10.5" cy="8" r="1.35" fill="var(--bg-raised)" />
      <circle cx="6.5" cy="11.5" r="1.35" fill="var(--bg-raised)" />
    </>
  ),
  wrench: (
    <path d="M10.4 2.8a3.2 3.2 0 0 0-3.9 4.2L2.8 10.7a1.3 1.3 0 0 0 1.9 1.9l3.7-3.7a3.2 3.2 0 0 0 4.2-3.9l-1.9 1.9-1.8-.4-.4-1.8 1.9-1.9Z" />
  ),
  users: (
    <>
      <circle cx="6.2" cy="5.6" r="2.2" />
      <path d="M2.4 13a3.8 3.8 0 0 1 7.6 0M10.8 4.2a1.8 1.8 0 0 1 0 3.4M13.6 13a3.2 3.2 0 0 0-2.4-3.1" />
    </>
  ),
  bolt: <path d="M9 1.8 3.8 8.8H8l-1 5.4 5.2-7H8l1-5.4Z" />,
  doc: (
    <>
      <path d="M4.2 2.4h5l2.6 2.6v8.6H4.2V2.4Z" />
      <path d="M9.2 2.4v2.6h2.6M6.2 8.2h3.6M6.2 10.8h2.6" />
    </>
  ),
  plug: <path d="M6.2 2.5v3M9.8 2.5v3M4.4 5.5h7.2v2.4a3.6 3.6 0 0 1-7.2 0V5.5ZM8 11.5v2.3" />,
  command: <path d="M9.8 3 6.2 13M4.4 5.5 2.4 8l2 2.5M11.6 5.5 13.6 8l-2 2.5" />,
};

function SlashIcon({ name, group, className }: { name: string; group: SlashGroup; className?: string }) {
  const icon = commandIcon(name, group);
  return (
    <svg
      className={className}
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {ICON_PATHS[icon]}
    </svg>
  );
}

export function useSlash({ value, onChange, sessionKey, agent, taRef }: {
  value: string;
  onChange: (v: string) => void;
  /** 不给就不弹（新建页还没有会话，不知道在哪个目录） */
  sessionKey?: string;
  agent?: Agent;
  taRef: RefObject<HTMLTextAreaElement | null>;
}): {
  node: ReactNode;
  chipsNode: ReactNode;
  body: string;
  hasChips: boolean;
  onBodyChange: (nextBody: string, nextCaret: number) => void;
  onKeyDown: (e: KeyboardEvent<HTMLTextAreaElement>) => boolean;
  /** 光标挪了（打字、点击、方向键）。InputBox 在 onSelect / onChange 里调 */
  onCaret: (pos: number) => void;
} {
  const agentCap = useAgentCapability(agent);
  const sigil = agentCap?.mentionSigil ?? (agent === 'codex' ? '$' : '/');
  const marks = mentionMarksFor({ mentionSigil: sigil });
  const [list, setList] = useState<SlashList | null>(() => (sessionKey ? memo.get(sessionKey) ?? null : null));
  const [picked, setPicked] = useState<Map<string, SlashChip>>(() => new Map());
  const mention = list?.mention ?? sigil;

  const known = useMemo(() => {
    const map = new Map<string, SlashChip>();
    if (list) {
      for (const c of list.commands) {
        map.set(c.name.toLowerCase(), {
          mention,
          name: c.name,
          desc: c.desc,
          group: c.group,
        });
      }
    }
    for (const [k, chip] of picked) {
      if (!map.has(k)) map.set(k, chip);
    }
    return map;
  }, [list, picked, mention]);

  const { chips, body } = useMemo(
    () => (sessionKey && agent ? splitLeadingCommands(value, known, marks) : { chips: [], body: value }),
    [sessionKey, agent, value, known, marks],
  );

  const [caret, setCaret] = useState(body.length);
  const clampedCaret = Math.min(caret, body.length);
  const token = sessionKey && agent ? tokenAt(body, clampedCaret, marks) : null;
  const effectiveAtStart = Boolean(token?.atStart && chips.length === 0);
  const [loading, setLoading] = useState(false);
  const [active, setActive] = useState(0);
  // Esc 收起后，同一个位置、同一段输入不再弹；改一个字就又弹
  const [dismissed, setDismissed] = useState<string | null>(null);
  const tokenKey = token ? `${token.start}:${body}` : null;
  const open = token !== null && dismissed !== tokenKey;
  // 草稿里一开始就带着 `/goal ...`（比如切回会话或失败放回输入框），先取命令表以还原胶囊
  const needsHydrate = Boolean(sessionKey && agent && value.length > 1 && marks.includes(value[0]) && value.includes(' '));

  // 头一次弹的时候去取：先拿记录里的（当场回），过期或没有再让服务端去问 agent
  const asked = useRef<string | null>(null);
  useEffect(() => {
    if ((!open && !needsHydrate) || !sessionKey || asked.current === sessionKey) return;
    asked.current = sessionKey;
    let alive = true;
    const put = (r: SlashList) => {
      memo.set(sessionKey, r);
      if (alive) setList(r);
    };
    (async () => {
      try {
        const cached = memo.get(sessionKey);
        const r = cached && !cached.stale ? cached : await api.commands(sessionKey);
        put(r);
        if (r.stale) {
          if (alive) setLoading(true);
          put(await api.commands(sessionKey, true));
        }
      } catch {
        // 取不到就当没有命令可列，输入照常
      } finally {
        if (alive) setLoading(false);
      }
    })();
    return () => { alive = false; };
  }, [open, needsHydrate, sessionKey]);

  const query = token?.query ?? '';
  const items = useMemo(() => {
    if (!open || !list || !token) return [];
    const scored: Array<[number, number, SlashCommand]> = [];
    list.commands.forEach((c, i) => {
      // 句中（或已有命令胶囊后）只给能写在句中的（技能、插件命令）；句首全给
      if (!effectiveAtStart && c.inline === false) return;
      const n = c.name.toLowerCase();
      let s = -1;
      if (!query) s = 0;
      else if (n.startsWith(query)) s = 3;
      else if (n.includes(query)) s = 2;
      else if ((c.desc ?? '').toLowerCase().includes(query)) s = 1;
      if (s >= 0) scored.push([s, i, c]);
    });
    return scored.sort((a, b) => b[0] - a[0] || a[1] - b[1]).slice(0, 80).map((x) => x[2]);
  }, [open, list, token, effectiveAtStart, query]);

  const at = Math.min(active, Math.max(0, items.length - 1));
  const rows = useRef<Array<HTMLButtonElement | null>>([]);
  useEffect(() => {
    rows.current[at]?.scrollIntoView({ block: 'nearest' });
  }, [at]);

  const focusBody = (pos: number) => {
    requestAnimationFrame(() => {
      const el = taRef.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(pos, pos);
    });
  };

  const pick = (c: SlashCommand) => {
    if (!token) return;
    const chip: SlashChip = { mention, name: c.name, desc: c.desc, group: c.group };
    setPicked((prev) => {
      const next = new Map(prev);
      next.set(c.name.toLowerCase(), chip);
      return next;
    });
    const stripped = stripToken(body, token);
    const nextChips = chips.some((x) => x.name.toLowerCase() === chip.name.toLowerCase())
      ? chips
      : [...chips, chip];
    onChange(joinCommandDraft(nextChips, stripped.body));
    setCaret(stripped.caret);
    setActive(0);
    focusBody(stripped.caret);
  };

  const removeChip = (index: number) => {
    const nextChips = chips.filter((_, i) => i !== index);
    onChange(joinCommandDraft(nextChips, body));
    focusBody(Math.min(clampedCaret, body.length));
  };

  const onBodyChange = (nextBody: string, nextCaret: number) => {
    onChange(joinCommandDraft(chips, nextBody));
    setCaret(nextCaret);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>): boolean => {
    if (e.nativeEvent.isComposing) return false;
    if (!open && chips.length > 0 && e.key === 'Backspace'
      && e.currentTarget.selectionStart === 0 && e.currentTarget.selectionEnd === 0) {
      e.preventDefault();
      removeChip(chips.length - 1);
      return true;
    }
    if (!open) return false;
    if (e.key === 'Escape') {
      e.preventDefault();
      setDismissed(tokenKey);
      return true;
    }
    if (!items.length) return false;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const d = e.key === 'ArrowDown' ? 1 : -1;
      setActive((at + d + items.length) % items.length);
      return true;
    }
    const c = items[at];
    // 句首已经打全了一个内置命令名，回车直接发出去（/compact、/context 这种不带参数的）。
    // /goal 例外：光一个 /goal 没有条件，回车先转成胶囊等人写条件；Tab 一律转胶囊
    if (e.key === 'Enter' && !e.shiftKey && c && effectiveAtStart && c.group === 'builtin'
      && query === c.name.toLowerCase() && c.name !== 'goal') return false;
    if ((e.key === 'Enter' && !e.shiftKey) || e.key === 'Tab') {
      e.preventDefault();
      if (c) pick(c);
      return true;
    }
    return false;
  };

  const chipsNode: ReactNode = chips.length > 0 ? (
    <>
      {chips.map((chip, i) => {
        const tip = chip.desc ?? `${chip.mention}${chip.name} · ${GROUP[chip.group]}`;
        return (
          <span
            className="slash-chip"
            key={`${chip.mention}${chip.name}-${i}`}
            data-slash-chip={chip.name}
          >
            <SlashIcon name={chip.name} group={chip.group} className="slash-chip-ico" />
            <span className="slash-chip-label">{chip.name}</span>
            <button
              type="button"
              className="slash-chip-x"
              aria-label={`移除 ${chip.mention}${chip.name}`}
              onMouseDown={(ev) => ev.preventDefault()}
              onClick={() => removeChip(i)}
            >
              <svg viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true">
                <path d="M2.2 2.2 7.8 7.8M7.8 2.2 2.2 7.8" />
              </svg>
            </button>
            <span className="slash-chip-tip" role="tooltip">
              {tip}
            </span>
          </span>
        );
      })}
    </>
  ) : null;

  let node: ReactNode = null;
  if (open) {
    node = (
      <div className="slash" role="listbox" aria-label={agent === 'codex' ? 'Codex 技能' : '斜杠命令'}>
        {!list || (loading && !list.commands.length) ? (
          <p className="slash-empty">正在读这台电脑上能用的{agent === 'codex' ? '技能' : '命令'}…</p>
        ) : !items.length ? (
          <p className="slash-empty">
            {list.commands.length
              ? (token && !effectiveAtStart && (agent === 'claude' || agent === 'antigravity') && !query
                ? '句子中间只能点名技能，这个会话没有可用的技能'
                : '没有对得上的')
              : `这个会话没有可列的${agent === 'codex' ? '技能' : '斜杠命令'}`}
          </p>
        ) : (
          <div className="slash-list">
            {items.map((c, i) => (
              <div key={c.name}>
                {/* 没在筛的时候分组：常用的在最前，其余按内置 / 技能 / 插件；在筛的时候按相关度排，不分组 */}
                {!query && (i === 0 || headOf(items[i - 1]) !== headOf(c)) && <div className="slash-group">{headOf(c)}</div>}
                <button
                  type="button"
                  ref={(el) => { rows.current[i] = el; }}
                  role="option"
                  aria-selected={i === at}
                  className={`slash-row${i === at ? ' is-active' : ''}`}
                  // 按下就选，不让输入框先失焦
                  onMouseDown={(ev) => { ev.preventDefault(); pick(c); }}
                  onMouseMove={() => { if (i !== at) setActive(i); }}
                >
                  <SlashIcon name={c.name} group={c.group} className="slash-row-ico" />
                  <span className="slash-name">{mention}{c.name}</span>
                  {c.desc && <span className="slash-desc">{c.desc}</span>}
                </button>
              </div>
            ))}
          </div>
        )}
        {agent === 'codex' && list && list.commands.length > 0 && (
          <p className="slash-foot">选中后转为技能标签并按 <code>$名字</code> 发送，Codex 会在本轮加载该技能</p>
        )}
        {loading && list && list.commands.length > 0 && <p className="slash-foot">正在更新…</p>}
      </div>
    );
  }
  return { node, chipsNode, body, hasChips: chips.length > 0, onBodyChange, onKeyDown, onCaret: setCaret };
}
