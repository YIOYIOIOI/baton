/**
 * Unified slash/skill command token parser, chip splitter, and capability-driven sigil helper (§11.1, P11).
 */

/**
 * Derive recognized trigger marks from `/api/v1/capabilities` agent capability declaration.
 * Never branches on hardcoded agent names when capability metadata is provided.
 */
export function mentionMarksFor(agentCap) {
  const sigil = agentCap?.mentionSigil ?? '/';
  return sigil === '$' ? '/$' : sigil;
}

export function tokenAt(value, caret, marks = '/') {
  const before = value.slice(0, Math.max(0, Math.min(caret, value.length)));
  let i = before.length;
  while (i > 0 && !/\s/.test(before[i - 1])) i -= 1;
  const word = before.slice(i);
  if (!word || !marks.includes(word[0])) return null;
  if (Array.from(word.slice(1)).some((ch) => marks.includes(ch))) return null;
  return {
    start: i,
    end: before.length,
    query: word.slice(1).toLowerCase(),
    atStart: before.slice(0, i).trim() === '',
  };
}

export function replaceToken(value, t, insert) {
  const after = value.slice(t.end);
  const text = `${insert}${after.startsWith(' ') ? '' : ' '}`;
  const next = value.slice(0, t.start) + text + after;
  return { value: next, caret: t.start + insert.length + 1 };
}

export function stripToken(value, t) {
  const before = value.slice(0, t.start);
  const after = value.slice(t.end);
  if (!before) {
    const trimmedAfter = after.startsWith(' ') ? after.slice(1) : after;
    return { body: trimmedAfter, caret: 0 };
  }
  if (before.endsWith(' ') && after.startsWith(' ')) {
    return { body: before + after.slice(1), caret: before.length };
  }
  if (!after && before.endsWith(' ')) {
    const trimmedBefore = before.slice(0, -1);
    return { body: trimmedBefore, caret: trimmedBefore.length };
  }
  return { body: before + after, caret: before.length };
}

export function splitLeadingCommands(value, known, marks = '/') {
  if (!value || !known.size) return { chips: [], body: value };
  const chips = [];
  let pos = 0;
  while (pos < value.length) {
    const ch = value[pos];
    if (!marks.includes(ch)) break;
    let end = pos + 1;
    while (end < value.length && !/\s/.test(value[end])) end += 1;
    if (end >= value.length || value[end] !== ' ') break;
    const rawName = value.slice(pos + 1, end);
    if (!rawName || [...rawName].some((c) => marks.includes(c))) break;
    const hit = known.get(rawName.toLowerCase());
    if (!hit) break;
    chips.push({ ...hit, mention: ch });
    pos = end + 1;
  }
  return { chips, body: value.slice(pos) };
}

export function joinCommandDraft(chips, body) {
  if (!chips.length) return body;
  return `${chips.map((c) => `${c.mention}${c.name}`).join(' ')} ${body}`;
}

export function commandIcon(name, group) {
  const n = name.toLowerCase();
  const base = n.includes(':') ? n.slice(n.lastIndexOf(':') + 1) : n;
  if (base === 'goal') return 'timer';
  if (base === 'compact' || base === 'autocompact') return 'compress';
  if (base === 'context' || base === 'usage' || base === 'usage-credits' || base === 'insights' || base === 'dataviz') return 'gauge';
  if (base === 'clear') return 'refresh';
  if (base === 'plan' || base === 'batch' || base === 'grill-me') return 'list';
  if (base === 'schedule' || base === 'loop' || base === 'automation') return 'clock';
  if (
    base === 'code-review' || base === 'security-review' || base === 'ultrareview'
    || base === 'isolated-review' || base === 'diff-gate' || base.startsWith('verify')
  ) return 'shield';
  if (base === 'browser' || base === 'web-scraping' || base === 'chrome-devtools') return 'globe';
  if (
    base === 'model' || base === 'effort' || base === 'config' || base === 'update-config'
    || base === 'output-style' || base === 'auto-mode-setup' || base === 'fewer-permission-prompts'
  ) return 'sliders';
  if (base === 'debug' || base === 'skill-doctor' || base === 'troubleshooting' || base.endsWith('-debugging')) return 'wrench';
  if (base === 'teamwork' || base === 'list-agents' || base === 'team-onboarding' || base.startsWith('swarm')) return 'users';
  if (base === 'boost' || base === 'advisor' || base === 'deep-research' || base === 'run') return 'bolt';
  if (base === 'simplify' || base === 'design' || base === 'impeccable' || base.includes('design') || base.includes('frontend')) return 'spark';
  if (base === 'recap' || base === 'rename' || base === 'init' || base === 'learn' || base === 'import' || base === 'claude-api') return 'doc';
  if (base === 'mcp' || group === 'plugin') return 'plug';
  if (group === 'skill') return 'spark';
  return 'command';
}
