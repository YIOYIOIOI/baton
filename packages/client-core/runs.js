/**
 * Unified tool/run grouping, classification, summarization, and live status helpers (§11.1).
 * Single source of truth replacing duplicate `web/src/runs.ts` & `app/src/api/runs.ts`.
 */

const KINDS = new Map([
  ['Read', 'read'], ['NotebookRead', 'read'],
  ['read_file', 'read'], ['view_file', 'read'], ['view_file_outline', 'read'], ['view_code_item', 'read'],
  ['Grep', 'search'], ['Glob', 'search'],
  ['grep_search', 'search'], ['code_search', 'search'], ['find_by_name', 'search'], ['list_dir', 'search'],
  ['Edit', 'edit'], ['MultiEdit', 'edit'], ['Write', 'edit'], ['NotebookEdit', 'edit'], ['apply_patch', 'edit'],
  ['edit_file', 'edit'], ['write_file', 'edit'], ['replace_file_content', 'edit'], ['multi_replace_file_content', 'edit'],
  ['Bash', 'shell'], ['PowerShell', 'shell'],
  ['shell', 'shell'], ['shell_command', 'shell'], ['exec_command', 'shell'], ['local_shell', 'shell'],
  ['run_command', 'shell'], ['send_command_input', 'shell'],
  ['WebSearch', 'web'], ['WebFetch', 'web'], ['web_search', 'web'], ['web__run', 'web'],
  ['search_web', 'web'], ['read_url_content', 'web'],
  ['Agent', 'agent'], ['Task', 'agent'], ['spawn_agent', 'agent'], ['invoke_subagent', 'agent'],
  ['AskUserQuestion', 'ask'], ['mcp__baton__ask', 'ask'],
  ['request_user_input', 'ask'], ['request_user_input_async', 'ask'], ['ask_question', 'ask'],
]);

const INNER = /\btools\.([A-Za-z_]\w*)\s*\(/;
const LOOKS_JS = /\b(?:await|const|let)\s|\bALL_TOOLS\b|\btext\(|=>/;
const PATCH_FILE = /\*\*\* (?:Add|Update|Delete) File: (.+?)(?=(?<!\\)\\n|\r?\n|"|$)/g;
const ORDER = ['read', 'search', 'edit', 'shell', 'web', 'agent', 'ask', 'other'];
const LIVE_LABELS = {
  read: '正在读文件',
  search: '正在搜索',
  edit: '正在改文件',
  shell: '正在跑命令',
  web: '正在上网查',
  agent: '子 agent 在干活',
  ask: '等你回答',
  other: '正在用工具',
};

function isRecord(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function str(v) {
  return typeof v === 'string' && v ? v : null;
}

function text(v) {
  if (typeof v === 'string') return v;
  if (v == null) return '';
  try { return JSON.stringify(v); } catch { return String(v); }
}

function unquote(s) {
  try { return JSON.parse(`"${s}"`); } catch { return s; }
}

function cutField(s, keys) {
  const m = new RegExp(`"(?:${keys})"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)`).exec(s);
  return m ? unquote(m[1].replace(/\\$/, '')) : null;
}

function leaf(p) {
  return p.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || p;
}

export function shortPath(p) {
  const sep = p.includes('\\') ? '\\' : '/';
  const parts = p.replace(/[\\/]+$/, '').split(/[\\/]/).filter(Boolean);
  return parts.length <= 2 ? p : `…${sep}${parts.slice(-2).join(sep)}`;
}

function firstLine(s) {
  const t = s.trim();
  const i = t.indexOf('\n');
  return (i < 0 ? t : t.slice(0, i)).trim().slice(0, 200);
}

function oneLine(s) {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > 120 ? `${t.slice(0, 120)}…` : t;
}

export function coerce(v) {
  if (typeof v !== 'string') return v;
  const s = v.trim();
  if (!(s.startsWith('{') || s.startsWith('['))) return v;
  try {
    const parsed = JSON.parse(s);
    return parsed !== null && typeof parsed === 'object' ? parsed : v;
  } catch {
    return v;
  }
}

export function displayName(name) {
  const m = /^mcp__(.+?)__(.+)$/.exec(name);
  return m ? `${m[1]} · ${m[2]}` : name;
}

function execKind(code) {
  const inner = INNER.exec(code);
  if (inner) return KINDS.get(inner[1]) ?? 'other';
  return LOOKS_JS.test(code) ? 'other' : 'shell';
}

function runKind(input) {
  const v = coerce(input);
  if (isRecord(v) && (str(v.command) ?? str(v.cmd))) return 'shell';
  return 'web';
}

export function kindOf(name, input) {
  if (!name) return 'other';
  if (name === 'exec') return execKind(text(input));
  if (name === 'run') return runKind(input);
  return KINDS.get(name) ?? 'other';
}

export function beadOf(kind) {
  switch (kind) {
    case 'read':
    case 'search':
      return 'read';
    case 'edit':
    case 'shell':
    case 'ask':
      return kind;
    default:
      return 'other';
  }
}

export function filesOf(name, input) {
  if (name === 'apply_patch' || name === 'exec') {
    return [...text(input).matchAll(PATCH_FILE)].map((m) => m[1].trim());
  }
  const v = coerce(input);
  if (isRecord(v)) {
    const p = str(v.file_path) ?? str(v.notebook_path) ?? str(v.Path) ?? str(v.TargetFile) ?? str(v.AbsolutePath);
    return p ? [p] : [];
  }
  const m = /"(?:file_path|notebook_path|Path|TargetFile|AbsolutePath)"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(text(input));
  return m ? [unquote(m[1])] : [];
}

function samePath(p) {
  return p.trim().replace(/[\\/]+/g, '/').toLowerCase();
}

function questionCount(input) {
  const v = coerce(input);
  return isRecord(v) && Array.isArray(v.questions) ? v.questions.length : 1;
}

export function commandOf(name, input) {
  if (name === 'exec') {
    const code = text(input);
    const m = /\btools\.\w+\(\s*\{[\s\S]*?\b(?:cmd|command)\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(code);
    if (m) return unquote(m[1]);
    return INNER.test(code) || LOOKS_JS.test(code) ? null : code;
  }
  const v = coerce(input);
  if (isRecord(v)) return str(v.command) ?? str(v.cmd) ?? str(v.CommandLine);
  if (typeof v !== 'string' || !v) return null;
  return v.trimStart().startsWith('{') ? (cutField(v, 'command|cmd|CommandLine') ?? v) : v;
}

export function webQuery(name, input, rec = null) {
  if (rec) {
    const direct = str(rec.query) ?? str(rec.Query) ?? str(rec.url) ?? str(rec.Url);
    if (direct) return direct;
    const first = (k, f) => {
      const arr = rec[k];
      return Array.isArray(arr) && isRecord(arr[0]) ? str(arr[0][f]) : null;
    };
    return first('search_query', 'q') ?? first('open', 'ref_id');
  }
  if (name === 'exec') {
    const m = /\bq\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(text(input));
    return m ? unquote(m[1]) : null;
  }
  return null;
}

/** Web-style grouping into `{ t: 'ev' } | { t: 'run', steps }` */
export function groupEvents(events) {
  const out = [];
  const byId = new Map();
  let run = null;

  const add = (step, id) => {
    if (!run) {
      run = { t: 'run', id, steps: [] };
      out.push(run);
    }
    run.steps.push(step);
  };
  const alone = (ev) => {
    run = null;
    out.push({ t: 'ev', ev });
  };

  for (const ev of events) {
    switch (ev.kind) {
      case 'tool_call': {
        const tool = { id: ev.id, call: ev };
        if (ev.tool?.id) byId.set(ev.tool.id, tool);
        add({ t: 'tool', tool }, ev.id);
        break;
      }
      case 'tool_result': {
        const mine = ev.tool?.id ? byId.get(ev.tool.id) : undefined;
        if (mine) mine.result = ev;
        else alone(ev);
        break;
      }
      case 'thinking':
        add({ t: 'think', ev }, ev.id);
        break;
      case 'turn_end':
        if (ev.error) alone(ev);
        break;
      default:
        alone(ev);
    }
  }

  return out.flatMap((it) => {
    if (it.t !== 'run' || it.steps.some((s) => s.t === 'tool')) return [it];
    return it.steps.flatMap((s) => (s.t === 'think' ? [{ t: 'ev', ev: s.ev }] : []));
  });
}

/** Mobile-style segmentation into `{ kind: 'calls', steps, ids } | { kind: 'one', event, ids }` */
export function segmentEvents(events) {
  const resultOf = new Map();
  for (const e of events) {
    if (e.kind === 'tool_result' && e.tool?.id) resultOf.set(e.tool.id, e);
  }
  const used = new Set();
  const out = [];
  let run = null;

  for (const e of events) {
    let step = null;
    switch (e.kind) {
      case 'tool_call': {
        const r = e.tool?.id ? resultOf.get(e.tool.id) : undefined;
        if (r) used.add(r.id);
        step = { t: 'call', pair: { call: e, result: r } };
        break;
      }
      case 'tool_result':
        if (used.has(e.id)) continue;
        step = { t: 'call', pair: { call: e } };
        break;
      case 'thinking':
        step = { t: 'think', event: e };
        break;
      case 'turn_end':
        if (!e.error && run) {
          run.covered.push(e);
          continue;
        }
        break;
      default:
        break;
    }

    if (!step) {
      run = null;
      out.push({ kind: 'one', event: e, ids: [e.id] });
      continue;
    }
    if (!run) {
      run = { kind: 'run', steps: [], covered: [] };
      out.push(run);
    }
    run.steps.push(step);
    run.covered.push(e);
    if (step.t === 'call' && step.pair.result) run.covered.push(step.pair.result);
  }

  return out.flatMap((s) => {
    if (s.kind === 'one') return [s];
    if (s.steps.some((x) => x.t === 'call')) {
      return [{ kind: 'calls', steps: s.steps, ids: s.covered.map((e) => e.id) }];
    }
    return s.covered.map((e) => ({ kind: 'one', event: e, ids: [e.id] }));
  });
}

export function summarizeTools(items, locale = 'zh') {
  const calls = new Map();
  const files = { read: new Set(), edit: new Set() };
  let questions = 0;

  for (const item of items) {
    const callEv = item.call;
    const name = callEv.tool?.name ?? null;
    const input = callEv.tool?.input;
    const kind = kindOf(name, input);
    calls.set(kind, (calls.get(kind) ?? 0) + 1);
    if (kind === 'read' || kind === 'edit') {
      const paths = filesOf(name, input);
      if (paths.length) for (const p of paths) files[kind].add(samePath(p));
      else files[kind].add(`#${item.id ?? callEv.id}`);
    }
    if (kind === 'ask') questions += Math.max(1, questionCount(input));
  }

  const parts = [];
  if (locale === 'en') {
    const plural = (n, one, many) => (n === 1 ? `${n} ${one}` : `${n} ${many}`);
    for (const kind of ORDER) {
      const n = calls.get(kind);
      if (!n) continue;
      switch (kind) {
        case 'read': parts.push(`Read ${plural(files.read.size, 'file', 'files')}`); break;
        case 'search': parts.push(`Searched ${n}x`); break;
        case 'edit': parts.push(`Edited ${plural(files.edit.size, 'file', 'files')}`); break;
        case 'shell': parts.push(`Ran ${plural(n, 'command', 'commands')}`); break;
        case 'web': parts.push(`Searched web ${n}x`); break;
        case 'agent': parts.push(`Spawned ${plural(n, 'subagent', 'subagents')}`); break;
        case 'ask': parts.push(`Asked ${plural(questions, 'question', 'questions')}`); break;
        default: parts.push(parts.length ? `Used ${plural(n, 'other tool', 'other tools')}` : `Used ${plural(n, 'tool', 'tools')}`);
      }
    }
    return parts.join(' · ');
  }

  for (const kind of ORDER) {
    const n = calls.get(kind);
    if (!n) continue;
    switch (kind) {
      case 'read': parts.push(`读了 ${files.read.size} 个文件`); break;
      case 'search': parts.push(`搜了 ${n} 次`); break;
      case 'edit': parts.push(`改了 ${files.edit.size} 个文件`); break;
      case 'shell': parts.push(`跑了 ${n} 条命令`); break;
      case 'web': parts.push(`上网查了 ${n} 次`); break;
      case 'agent': parts.push(`派了 ${n} 个子 agent`); break;
      case 'ask': parts.push(`问了你 ${questions} 个问题`); break;
      default: parts.push(parts.length ? `用了 ${n} 次其他工具` : `用了 ${n} 次工具`);
    }
  }
  return parts.join('、');
}

export function liveLabel(steps) {
  const last = steps[steps.length - 1];
  if (!last) return '正在想下一步';
  if (last.t === 'think') return '正在思考';
  if (last.pair?.result || last.tool?.result) return '正在想下一步';
  const callEv = last.pair?.call ?? last.tool?.call;
  const tool = callEv?.kind === 'tool_call' ? callEv.tool : undefined;
  if (!tool) return '正在想下一步';
  return LIVE_LABELS[kindOf(tool.name, tool.input)];
}

export function failedOf(pair) {
  return (pair.result ?? pair.call).tool?.failed === true;
}

function actOf(name, input) {
  const kind = kindOf(name, input);
  const v = coerce(input);
  const rec = isRecord(v) ? v : null;
  switch (kind) {
    case 'shell': {
      const c = commandOf(name, input);
      return c ? `跑 ${oneLine(c)}` : '跑命令';
    }
    case 'read':
    case 'edit': {
      const f = filesOf(name, input)[0];
      const verb = kind === 'read' ? '读' : '改';
      return f ? `${verb} ${leaf(f)}` : `${verb}文件`;
    }
    case 'search': {
      const p = rec && (str(rec.pattern) ?? str(rec.Pattern) ?? str(rec.Query) ?? str(rec.SearchPath));
      return p ? `搜 ${oneLine(p)}` : '搜索';
    }
    case 'web': {
      const q = webQuery(name, input, rec);
      return q ? `上网查 ${oneLine(q)}` : '上网查';
    }
    case 'agent': {
      const d = rec && (str(rec.description) ?? str(rec.task_name) ?? str(rec.Role) ?? str(rec.TypeName));
      return d ? `派子 agent：${oneLine(d)}` : '派子 agent';
    }
    case 'ask':
      return '等你回答';
    default:
      return name ? `用 ${displayName(name)}` : '在用工具';
  }
}

export function doingOf(events) {
  const done = new Set();
  let last = null;

  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i];
    if (ev.kind === 'turn_end') continue;
    last ??= ev;
    if (ev.kind === 'tool_result') {
      if (ev.tool?.id) done.add(ev.tool.id);
      continue;
    }
    if (ev.kind === 'tool_call') {
      if (!ev.tool?.id || !done.has(ev.tool.id)) return actOf(ev.tool?.name, ev.tool?.input);
      continue;
    }
    break;
  }

  if (!last) return null;
  switch (last.kind) {
    case 'thinking': return '在思考';
    case 'tool_result': return '在想下一步';
    case 'text': return last.role === 'user' ? '刚开始' : '在想下一步';
    default: return null;
  }
}

export function argOf(name, input) {
  const kind = kindOf(name, input);
  const v = coerce(input);
  const rec = isRecord(v) ? v : null;
  let got = null;
  switch (kind) {
    case 'shell':
      got = commandOf(name, input);
      break;
    case 'read':
    case 'edit': {
      const files = filesOf(name, input);
      if (files.length) return files.length > 1 ? `${shortPath(files[0])} 等 ${files.length} 个文件` : shortPath(files[0]);
      break;
    }
    case 'search':
      got = rec && (str(rec.pattern) ?? str(rec.Pattern) ?? str(rec.query) ?? str(rec.Query) ?? str(rec.SearchPath));
      break;
    case 'web':
      got = webQuery(name, input, rec);
      break;
    case 'agent':
      got = rec && (str(rec.description) ?? str(rec.task_name) ?? str(rec.Role) ?? str(rec.TypeName));
      break;
    default:
      break;
  }
  if (got) return firstLine(got);
  if (rec) {
    const first = str(rec.command) ?? str(rec.CommandLine) ?? str(rec.file_path) ?? str(rec.Path)
      ?? str(rec.TargetFile) ?? str(rec.AbsolutePath) ?? str(rec.path) ?? str(rec.pattern)
      ?? str(rec.Pattern) ?? str(rec.query) ?? str(rec.Query) ?? str(rec.url) ?? str(rec.Url);
    if (first) return firstLine(first);
    return Object.keys(rec).length ? JSON.stringify(rec).slice(0, 120) : '';
  }
  return typeof v === 'string' ? firstLine(v) : '';
}
