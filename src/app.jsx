import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import {
  ReactFlow, ReactFlowProvider, Background, Controls, Handle, Position,
  addEdge, useNodesState, useEdgesState, useReactFlow, BaseEdge, EdgeLabelRenderer, getBezierPath, useInternalNode, ConnectionMode,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import './styles.css';
import { PROVIDERS, providerLabel, nodeLabel, browserMode, api, browserKey, workspaceFileUrl } from './engine.js';
import { TEMPLATES } from './templates.js';
const ARROW = { type: 'arrowclosed', width: 14, height: 14 };
import { runAssistant, applyActions, ASSISTANT_BOX } from './assistant.js';

const STORE = 'agent-company:v1';
const RunCtx = createContext({ run: {}, health: {}, catalog: {}, files: [] });
const CHAT_STORE = 'agent-company:chat';
const PROVIDER_OPTIONS = { claude: 'Claude (Claude Code)', codex: 'GPT (Codex CLI)', gemini: 'Gemini (Antigravity CLI)', mock: 'Mock (free, fake answers)' };
const TYPE_COLOR = { goal: '#8B6CF6', council: '#E0B341', result: '#C9CED6', file: '#F472B6' };
const colorOf = (n) => (n.type === 'dept' ? 'rgba(0,0,0,0)' : n.type === 'agent' ? PROVIDERS[n.data.provider]?.color : TYPE_COLOR[n.type]) || '#888';

// ---------- small utils ----------
const fmtMs = (ms) => (ms == null ? '' : ms < 1000 ? `${ms}ms` : ms < 60000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.floor(ms / 60000)}m${String(Math.round((ms % 60000) / 1000)).padStart(2, '0')}s`);
const fmtTok = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : String(n || 0));
function fmtReset(iso) {
  const d = Date.parse(iso) - Date.now();
  if (isNaN(d)) return '';
  if (d <= 0) return 'reset passed';
  const mins = Math.round(d / 60e3), h = Math.floor(mins / 60), m = mins % 60;
  return h >= 48 ? `resets in ${Math.round(h / 24)}d` : `resets in ${h ? `${h}h${String(m).padStart(2, '0')}` : `${m}m`}`;
}
function useTick(active) {
  const [, set] = useState(0);
  useEffect(() => {
    if (!active) return;
    const t = setInterval(() => set((x) => x + 1), 1000);
    return () => clearInterval(t);
  }, [active]);
}
const strip = (n) => ({ id: n.id, type: n.type, position: n.position, data: n.data });
const stripE = (e) => ({ id: e.id, source: e.source, target: e.target, ...(e.data?.points?.length ? { data: { points: e.data.points } } : {}) });
const graphOf = (nodes, edges) => ({ nodes: nodes.map(strip), edges: edges.map(stripE) });
function loadInitial() {
  const settings = { chat: { provider: 'claude', model: '', effort: '' }, chatOpen: true, chatHeight: 260, workspaceOpen: true, workspaceHeight: 220, dockTab: 'messages', showAllMessages: false, seen: {}, historyOpen: true, currentCompany: '' };
  try {
    const j = JSON.parse(localStorage.getItem(STORE));
    // before v1.0 the canvas lived in the browser: it becomes the first company
    if (j) return { legacy: j.nodes ? { nodes: j.nodes, edges: j.edges || [] } : null, settings: { ...settings, ...(j.settings || {}) } };
  } catch {}
  return { legacy: null, settings };
}

// ---------- boxes ----------
const turnsTxt = (n) => (n ? ` · ${n} turn${n > 1 ? 's' : ''}` : '');
const hhmm = (t) => { const d = new Date(t); return d.toDateString() === new Date().toDateString() ? d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : d.toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' }); };
function StatusPill({ s }) {
  useTick(s?.status === 'working');
  if (!s?.status || s.status === 'idle' || s.status === 'ready') return null;
  const text = {
    working: `${s.phase ? s.phase : `turn ${s.turns || 1}`} · ${fmtMs(Date.now() - s.startedAt)}`,
    queued: 'starting', continuing: `keeps working${turnsTxt(s.turns)}`, waiting: `waiting for replies${turnsTxt(s.turns)}`,
    sleeping: `follow-up at ${s.wakeAt ? hhmm(s.wakeAt) : '?'}`, resting: `${s.limit ? 'quota: retries' : 'error: retries'} at ${s.restUntil ? hhmm(s.restUntil) : '?'}`,
    done: `done${turnsTxt(s.turns)}`, limit: `turn limit reached${turnsTxt(s.turns)}`, stopped: 'stopped', error: 'error',
  }[s.status] || s.status;
  return <span className={`pill st-${s.status}`} title={s.status === 'resting' ? s.error : undefined}>{text}</span>;
}

// What a working agent is doing now, read live from its CLI. "Quiet" = the CLI said nothing for a while
// outside a command (a long command, like a build, is busy, not quiet).
const QUIET_MS = 10 * 60000;
const isQuiet = (s) => !!(s?.status === 'working' && s.activity && !s.activity.tool && !s.activity.queued && Date.now() - s.activity.lastAt > QUIET_MS);
function activityText(a) {
  const now = Date.now(), quiet = now - a.lastAt, inStep = now - a.stepAt;
  if (a.queued) return `${a.step} · ${fmtMs(inStep)}`;
  if (a.tool) return `${a.step} · for ${fmtMs(inStep)}`;
  if (quiet > QUIET_MS) return `no activity for ${fmtMs(quiet)} · last: ${a.step}`;
  return `${a.step}${quiet > 20000 ? ` · last activity ${fmtMs(quiet)} ago` : ''}`;
}
function Activity({ s, long }) {
  useTick(s?.status === 'working' && !!s.activity);
  if (s?.status !== 'working' || !s.activity) return null;
  const quiet = isQuiet(s);
  return (
    <div className={`activity ${quiet ? 'quiet' : s.activity.tool ? 'tool' : ''} ${long ? 'long' : ''}`}
      title={quiet ? 'Its CLI has said nothing for a while: it may be stuck. You can restart it from its panel.' : 'What it is doing now, live'}>
      <span className="act-dot" />{activityText(s.activity)}
    </div>
  );
}

function Card({ id, color, kicker, title, sub, selected, children, target = true, source = true, warn, preview = true }) {
  const { run } = useContext(RunCtx);
  const s = run[id];
  return (
    <div className={`card ${selected ? 'sel' : ''} ${s?.status ? 'is-' + s.status : ''}`} style={{ '--c': color }}>
      {target && <Handle type="target" position={Position.Left} />}
      <div className="card-head"><span className="kicker">{kicker}</span><StatusPill s={s} /></div>
      <div className="card-title">{title}</div>
      {sub && <div className="card-sub">{sub}</div>}
      <Activity s={s} />
      {warn && <div className="card-warn">⚠ {warn}</div>}
      {children}
      {s?.pending > 0 && <div className="card-inbox">✉ {s.pending} new message{s.pending > 1 ? 's' : ''}</div>}
      {s?.error && s.status === 'error' && <div className="card-err">{s.error.slice(0, 180)}</div>}
      {preview && s?.status !== 'error' && s?.output && <div className="card-out">{s.output.slice(0, 160)}{s.output.length > 160 ? '…' : ''}</div>}
      {source && <Handle type="source" position={Position.Right} />}
    </div>
  );
}

// Agents and councils are drawn as people: an avatar in the provider's colour, the name under it.
const AVATAR = 68, MINI = 46, OVERLAP = 14;
const PRESENCE = { working: 'busy', queued: 'busy', continuing: 'busy', waiting: 'away', sleeping: 'away', resting: 'warn', limit: 'warn', error: 'err', done: 'ok', stopped: 'off' };
function Avatar({ color, size = AVATAR, presence, chair, title }) {
  return (
    <div className="avatar" style={{ '--c': color, width: size, height: size }} title={title}>
      <div className="face">
        <svg viewBox="0 0 64 64" aria-hidden="true"><circle cx="32" cy="24.5" r="11.5" /><path d="M9 62c0-14 10.3-23 23-23s23 9 23 23z" /></svg>
      </div>
      {presence && <span className={`presence pr-${presence}`} />}
      {chair && <span className="chair-mark" title="Chair: writes the decision">★</span>}
    </div>
  );
}
function Person({ id, color, avatar, anchor, meta, name, selected, warn, children }) {
  const { run } = useContext(RunCtx);
  const s = run[id];
  return (
    <div className={`person ${selected ? 'sel' : ''} ${s?.status ? 'is-' + s.status : ''}`} style={{ '--c': color }}>
      <Handle type="target" position={Position.Left} style={{ left: `calc(50% - ${anchor.half}px)`, top: anchor.cy }} />
      {avatar}
      <div className="p-name">{name}</div>
      {meta && <div className="p-meta">{meta}</div>}
      <StatusPill s={s} />
      <Activity s={s} />
      {warn && <div className="card-warn">⚠ {warn}</div>}
      {children}
      {s?.pending > 0 && <div className="card-inbox">✉ {s.pending} new message{s.pending > 1 ? 's' : ''}</div>}
      {s?.error && s.status === 'error' && <div className="card-err">{s.error.slice(0, 180)}</div>}
      <Handle type="source" position={Position.Right} style={{ right: `calc(50% - ${anchor.half}px)`, top: anchor.cy }} />
    </div>
  );
}
// where links meet a person: the sides of its avatar (or of the council's group of avatars)
const faceOf = (type, members) => (type === 'council'
  ? { half: (Math.max(1, members || 1) * MINI - (Math.max(1, members || 1) - 1) * OVERLAP) / 2 + 1, cy: MINI / 2 }
  : { half: AVATAR / 2 + 1, cy: AVATAR / 2 });

function GoalNode({ id, data, selected }) {
  const t = data.text || '';
  return <Card id={id} color={TYPE_COLOR.goal} kicker="GOAL" title={data.title || 'Goal'} sub={t.slice(0, 140) + (t.length > 140 ? '…' : '')} selected={selected} preview={false} />;
}
function AgentNode({ id, data, selected }) {
  const { health, run } = useContext(RunCtx);
  const p = PROVIDERS[data.provider] || PROVIDERS.mock;
  const missing = health[data.provider] && !health[data.provider].found;
  const bm = browserMode(data);
  const kick = [p.label.toUpperCase(), data.model, data.effort, bm === 'own' ? '🌐' : null].filter(Boolean).join(' · ');
  return <Person id={id} color={p.color} anchor={faceOf('agent')} avatar={<Avatar color={p.color} presence={PRESENCE[run[id]?.status]} title={p.label} />} meta={kick}
    name={data.name || 'Agent'} selected={selected} warn={missing ? `${p.label} CLI not found` : null} />;
}
function CouncilNode({ id, data, selected }) {
  const { health, run } = useContext(RunCtx);
  const members = data.members || [];
  const missing = [...new Set([...members, data.chairman])].filter((m) => health[m] && !health[m].found);
  const chair = members.indexOf(data.chairman || members[0]);
  const group = (
    <div className="group" style={{ '--ov': `${OVERLAP}px` }}>
      {(members.length ? members : ['mock']).map((m, i) => (
        <Avatar key={i} color={PROVIDERS[m]?.color || '#888'} size={MINI} chair={i === chair} title={[providerLabel(m), data.models?.[i]].filter(Boolean).join(' · ')}
          presence={i === (chair < 0 ? 0 : chair) ? PRESENCE[run[id]?.status] : null} />
      ))}
    </div>
  );
  return (
    <Person id={id} color={TYPE_COLOR.council} anchor={faceOf('council', members.length)} avatar={group} meta={`COUNCIL · ${data.rounds || 1} ROUND${(data.rounds || 1) > 1 ? 'S' : ''}`} name={data.name || 'Council'} selected={selected}
      warn={missing.length ? `CLI not found: ${missing.map(providerLabel).join(', ')}` : null}>
      <div className="chips">
        {members.map((m, i) => <span key={i} className="chip" style={{ '--c': PROVIDERS[m]?.color }}>{[providerLabel(m), data.models?.[i], data.efforts?.[i]].filter(Boolean).join(' · ')}</span>)}
        <span className="chip chair">chair: {providerLabel(data.chairman || members[0])}</span>
      </div>
    </Person>
  );
}
function OutputNode({ id, data, selected }) {
  return <Card id={id} color={TYPE_COLOR.result} kicker="OUTPUT" title={data.name || 'Output'} selected={selected} />;
}
function FileNode({ id, data, selected }) {
  const { files } = useContext(RunCtx);
  const abs = isAbs(data.file), f = files.find((x) => x.name === data.file);
  const base = String(data.file || '').split(/[\\/]/).pop();
  const how = { auto: '', content: ' · pasted', path: ' · by path' }[data.share || 'auto'];
  const sub = !data.file ? 'no file chosen' : abs ? `${base} · on this PC${how}` : `${data.file}${f ? ` · ${fmtSize(f.size)}` : ' · not in the company folder'}${how}`;
  return <Card id={id} color={TYPE_COLOR.file} kicker="FILE" title={data.name || 'File'} sub={sub} selected={selected} preview={false} />;
}
// Department frame: drawn around the boxes sharing a department name. Drag its label to move them together.
function DeptNode({ data }) {
  return (
    <div className="dept" style={{ width: data.w, height: data.h }}>
      <div className="dept-label" title="Drag to move the whole department">{data.label} <span>· {data.count}</span></div>
    </div>
  );
}
const nodeTypes = { goal: GoalNode, agent: AgentNode, council: CouncilNode, result: OutputNode, file: FileNode, dept: DeptNode };

// ---------- links (bendable) ----------
function smoothPath(pts) {
  let d = `M ${pts[0].x},${pts[0].y}`;
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[i - 1] || pts[i], p1 = pts[i], p2 = pts[i + 1], p3 = pts[i + 2] || p2;
    d += ` C ${p1.x + (p2.x - p0.x) / 6},${p1.y + (p2.y - p0.y) / 6} ${p2.x - (p3.x - p1.x) / 6},${p2.y - (p3.y - p1.y) / 6} ${p2.x},${p2.y}`;
  }
  return d;
}
// Links are two-way, so they are drawn between the nearest sides of the two boxes ("floating"), whatever dots were used.
function rectOf(n) {
  const p = n.internals.positionAbsolute, w = n.measured?.width || 220, h = n.measured?.height || 120;
  const r = { x: p.x, y: p.y, w, h, cx: p.x + w / 2, cy: p.y + h / 2 };
  if (n.type === 'agent' || n.type === 'council') { const f = faceOf(n.type, n.data?.members?.length); r.face = { half: f.half, cy: p.y + f.cy }; }
  return r;
}
function borderPoint(r, toward) {
  const dx = toward.x - r.cx, dy = toward.y - r.cy;
  if (!dx && !dy) return { x: r.cx, y: r.y + r.h, pos: Position.Bottom };
  const t = Math.min(dx ? (r.w / 2) / Math.abs(dx) : Infinity, dy ? (r.h / 2) / Math.abs(dy) : Infinity);
  const x = r.cx + dx * t, y = r.cy + dy * t;
  const pos = Math.abs(x - r.x) < 1 ? Position.Left : Math.abs(x - r.x - r.w) < 1 ? Position.Right : Math.abs(y - r.y) < 1 ? Position.Top : Position.Bottom;
  if (r.face) { // a person: sides and top of the avatar, bottom under the name
    if (pos === Position.Left || pos === Position.Right) return { x: r.cx + (pos === Position.Left ? -1 : 1) * r.face.half, y: r.face.cy, pos };
    return { x: r.cx, y: pos === Position.Top ? r.y : r.y + r.h, pos };
  }
  return { x, y, pos };
}
const NORMAL = { [Position.Left]: [-1, 0], [Position.Right]: [1, 0], [Position.Top]: [0, -1], [Position.Bottom]: [0, 1] };
function FlowEdge({ id, source, target, sourceX, sourceY, targetX, targetY, data, selected, markerEnd, markerStart, style }) {
  const { updateEdge } = useContext(RunCtx);
  const rf = useReactFlow();
  const sn = useInternalNode(source), tn = useInternalNode(target);
  const pts = data?.points || [];
  const way = pts;
  let sp = { x: sourceX, y: sourceY, pos: Position.Right }, tp = { x: targetX, y: targetY, pos: Position.Left };
  if (sn && tn) {
    const rs = rectOf(sn), rt = rectOf(tn);
    sp = borderPoint(rs, way[0] || { x: rt.cx, y: rt.cy });
    tp = borderPoint(rt, way[way.length - 1] || { x: rs.cx, y: rs.cy });
  }
  let path, lx, ly;
  if (way.length) {
    const [snx, sny] = NORMAL[sp.pos], [tnx, tny] = NORMAL[tp.pos];
    path = smoothPath([{ x: sp.x, y: sp.y }, { x: sp.x + snx * 22, y: sp.y + sny * 22 }, ...way, { x: tp.x + tnx * 22, y: tp.y + tny * 22 }, { x: tp.x, y: tp.y }]);
    const a = way[Math.floor((way.length - 1) / 2)], b = way[Math.ceil((way.length - 1) / 2)];
    lx = (a.x + b.x) / 2; ly = (a.y + b.y) / 2;
  } else {
    [path, lx, ly] = getBezierPath({ sourceX: sp.x, sourceY: sp.y, sourcePosition: sp.pos, targetX: tp.x, targetY: tp.y, targetPosition: tp.pos });
  }
  sourceX = sp.x; sourceY = sp.y; targetX = tp.x; targetY = tp.y;
  const startDrag = (index, start) => (ev) => {
    ev.stopPropagation(); ev.preventDefault();
    let cur = start;
    const move = (e) => {
      const p = rf.screenToFlowPosition({ x: e.clientX, y: e.clientY });
      cur = cur.map((q, j) => (j === index ? { x: Math.round(p.x), y: Math.round(p.y) } : q));
      updateEdge(id, { points: cur });
    };
    const up = () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); };
    window.addEventListener('pointermove', move); window.addEventListener('pointerup', up);
  };
  const handles = [];
  if (selected) {
    const chain = [{ x: sourceX, y: sourceY }, ...way, { x: targetX, y: targetY }];
    way.forEach((p, i) => handles.push(
      <div key={`p${i}`} className="wp nodrag nopan" style={{ transform: `translate(-50%,-50%) translate(${p.x}px,${p.y}px)` }}
        onPointerDown={startDrag(i, way)} onDoubleClick={(e) => { e.stopPropagation(); updateEdge(id, { points: way.filter((_, j) => j !== i) }); }}
        title="Drag to move. Double-click to remove." />,
    ));
    for (let i = 0; i < chain.length - 1; i++) {
      const m = { x: Math.round((chain[i].x + chain[i + 1].x) / 2), y: Math.round((chain[i].y + chain[i + 1].y) / 2) };
      handles.push(
        <div key={`m${i}`} className="wp add nodrag nopan" style={{ transform: `translate(-50%,-50%) translate(${m.x}px,${m.y}px)` }}
          onPointerDown={(e) => { const np = [...way.slice(0, i), m, ...way.slice(i)]; updateEdge(id, { points: np }); startDrag(i, np)(e); }}
          title="Drag to bend the link here">+</div>,
      );
    }
  }
  return (
    <>
      <BaseEdge id={id} path={path} markerEnd={markerEnd} markerStart={markerStart} style={style} interactionWidth={22} />
      <EdgeLabelRenderer>
        {data?.msg && <div className="edge-tag msg" style={{ transform: `translate(-50%,-50%) translate(${lx}px,${ly}px)` }}>✉ {data.msg}</div>}
        {handles}
      </EdgeLabelRenderer>
    </>
  );
}
const edgeTypes = { flow: FlowEdge };

// ---------- quota bar ----------
function QuotaChip({ id, q, h }) {
  const color = PROVIDERS[id].color;
  const name = <span className="q-name"><span className={`dot ${h ? (h.found ? 'ok' : 'ko') : ''}`} /><b>{PROVIDERS[id].label}</b></span>;
  if (!q) return <div className="quota" style={{ '--c': color }}>{name}<span className="q-note muted">…</span></div>;
  const rep = q.reported?.limits || [];
  let bars = [];
  const short = (t) => t.replace(/\bgemini\b/ig, '').replace(/\bmodels?\b/ig, '').replace(/\bweekly\b/ig, 'week').replace(/·/g, ' ').replace(/\s+/g, ' ').trim() || t;
  // the white mark on a weekly bar shows how far into the week you are: usage left of it = ahead of pace
  const paceOf = (l) => {
    if (!l.resetsAt || !/week|7.?d|seven/i.test(l.label)) return null;
    const left = new Date(l.resetsAt).getTime() - Date.now();
    return Number.isFinite(left) ? Math.max(0, Math.min(100, 100 * (1 - left / (7 * 86400000)))) : null;
  };
  if (rep.length) bars = rep.slice(0, 2).map((l) => ({ label: short(l.label), pct: l.usedPercent, reset: l.resetsAt, off: l.disabled, pace: paceOf(l) }));
  else if (q.budget.runs) bars = [{ label: 'budget', pct: (100 * q.runs) / q.budget.runs }];
  else if (q.budget.tokens) bars = [{ label: 'budget', pct: (100 * q.tokens) / q.budget.tokens }];
  const tip = [
    `${PROVIDERS[id].label}: ${h?.found ? h.path : 'CLI not found'}`,
    h?.hint || '',
    `This app, last ${q.window}: ${q.runs} runs, ${fmtTok(q.tokens)} tokens`,
    rep.length ? `Plan limits from ${q.reported.source}, ${new Date(q.reported.at).toLocaleString()}:\n${rep.map((l) => `  ${l.label}: ${l.disabled ? 'disabled' : `${Math.round(l.usedPercent)}% used`}${l.resetsAt ? ', ' + fmtReset(l.resetsAt) : ''}`).join('\n')}`
      : q.reported?.note ? `Plan limit: ${q.reported.note}` : 'Plan limit: not reported by this CLI. Set a budget in config.json for a meter.',
    bars.some((b) => b.pace != null) ? 'White mark on the week bar: how much of the week has passed. Usage beyond it = using the week faster than its pace.' : '',
  ].filter(Boolean).join('\n');
  const empty = h && !h.found ? 'CLI not found (hover)' : q.reported?.note || 'limit not reported';
  return (
    <div className="quota" style={{ '--c': color }} title={tip}>
      {name}
      {bars.length ? bars.map((b) => (
        <React.Fragment key={b.label}>
          <span className="q-lbl">{b.label}</span>
          <div className="meter">
            {!b.off && <i style={{ width: `${Math.min(100, b.pct)}%`, background: b.pct > 85 ? '#E5484D' : b.pct > 60 ? '#F5A524' : 'var(--c)' }} />}
            {!b.off && b.pace != null && <b className="pace" style={{ left: `${b.pace}%` }} />}
          </div>
          <span className="q-pct">{b.off ? 'off' : `${Math.round(b.pct)}%`}</span>
          <span className="muted q-reset">{b.reset && !b.off ? fmtReset(b.reset).replace('resets in ', '↻ ') : ''}</span>
        </React.Fragment>
      )) : <span className={`q-note ${h && !h.found ? 'warn' : 'muted'}`}>{empty}</span>}
    </div>
  );
}

// ---------- inspector ----------
const Field = ({ label, children }) => <label className="field"><span>{label}</span>{children}</label>;
// Shell & files (on by default): the agent runs commands and writes files in one folder of the workspace
const SHELL_BLOCKED_TEXT = 'rm, del, Remove-Item, format, dd, diskpart, shutdown, sudo, reg, git clean, git reset --hard, git push --force…';
function ShellFields({ d, set }) {
  const on = d.shell !== 'off';
  const [folder, setFolder] = useState(d.shellFolder || '');
  const [cmds, setCmds] = useState(d.shellCommands || '');
  useEffect(() => { setFolder(d.shellFolder || ''); setCmds(d.shellCommands || ''); }, [d.shellFolder, d.shellCommands]);
  if (d.provider === 'mock') return null;
  return (
    <Field label="Shell & files">
      <div className="custom-model">
        <select value={on ? 'on' : 'off'} onChange={(e) => set({ shell: e.target.value })}>
          <option value="on">On, in one workspace folder</option>
          <option value="off">Off (text only, reads files)</option>
        </select>
      </div>
      {on && (
        <>
          <input value={folder} placeholder="Folder in the workspace (default: one shared by this company)" onChange={(e) => setFolder(e.target.value)} onBlur={() => set({ shellFolder: folder.trim() })} title="In the data folder's workspace. Agents with the same folder share it." />
          <input value={cmds} placeholder="Allowed commands (empty: all except destructive ones)" onChange={(e) => setCmds(e.target.value)} onBlur={() => set({ shellCommands: cmds })} />
          <p className="hint">{d.provider === 'claude' ? `Refused to Claude: ${SHELL_BLOCKED_TEXT}`
            : d.provider === 'codex' ? 'GPT (Codex): writes only in this folder (its sandbox), any command; it is told not to delete.'
            : 'Gemini (agy): runs without its permission checks; it is told not to delete.'}</p>
        </>
      )}
    </Field>
  );
}
const ProviderSelect = ({ value, onChange, short }) => (
  <select value={value} onChange={(e) => onChange(e.target.value)}>
    {Object.keys(PROVIDERS).map((k) => <option key={k} value={k}>{short ? providerLabel(k) : PROVIDER_OPTIONS[k]}</option>)}
  </select>
);

function ModelPicker({ provider, value, onChange }) {
  const { catalog } = useContext(RunCtx);
  const list = catalog?.[provider]?.models || [];
  const [custom, setCustom] = useState(false);
  if (custom || (value && !list.some((m) => m.id === value))) {
    return (
      <div className="custom-model">
        <input value={value || ''} placeholder="model id" onChange={(e) => onChange(e.target.value)} autoFocus={custom} />
        <button className="ghost" title="Back to the list" onClick={() => { setCustom(false); onChange(''); }}>☰</button>
      </div>
    );
  }
  return (
    <select value={value || ''} onChange={(e) => (e.target.value === '__custom' ? setCustom(true) : onChange(e.target.value))}>
      <option value="">Default</option>
      {list.map((m) => <option key={m.id} value={m.id}>{m.label && m.label !== m.id ? `${m.label} · ${m.id}` : m.id}{m.isDefault ? ' (default)' : ''}</option>)}
      <option value="__custom">Custom…</option>
    </select>
  );
}
function EffortPicker({ provider, model, value, onChange }) {
  const { catalog } = useContext(RunCtx);
  const c = catalog?.[provider];
  const m = c?.models?.find((x) => x.id === model);
  const efforts = (m?.efforts?.length ? m.efforts : c?.efforts) || [];
  if (!efforts.length) return <select disabled><option>n/a</option></select>;
  return (
    <select value={value || ''} onChange={(e) => onChange(e.target.value)}>
      <option value="">Default{m?.defaultEffort ? ` (${m.defaultEffort})` : ''}</option>
      {efforts.map((e) => <option key={e} value={e}>{e}</option>)}
      {value && !efforts.includes(value) && <option value={value}>{value}</option>}
    </select>
  );
}
function CatalogNote({ provider }) {
  const { catalog, refreshModels, modelsBusy } = useContext(RunCtx);
  const src = catalog?.[provider]?.source;
  if (!src || provider === 'mock') return null;
  return (
    <p className="hint">Models: {src}. {provider !== 'claude' && <a href="#" onClick={(e) => { e.preventDefault(); if (!modelsBusy) refreshModels(); }}>{modelsBusy ? 'asking the CLIs…' : '↻ refresh from CLI'}</a>}</p>
  );
}

function CouncilFields({ d, set }) {
  const members = d.members || [];
  const at = (arr, i) => (arr || [])[i] || '';
  const setAt = (key, i, v) => { const a = [...(d[key] || [])]; while (a.length < members.length) a.push(''); a[i] = v; set({ [key]: a }); };
  const setProvider = (i, v) => set({
    members: members.map((m, j) => (j === i ? v : m)),
    models: members.map((_, j) => (j === i ? '' : at(d.models, j))),
    efforts: members.map((_, j) => (j === i ? '' : at(d.efforts, j))),
  });
  const remove = (i) => set({
    members: members.filter((_, j) => j !== i),
    models: members.map((_, j) => at(d.models, j)).filter((_, j) => j !== i),
    efforts: members.map((_, j) => at(d.efforts, j)).filter((_, j) => j !== i),
  });
  const chair = d.chairman || members[0] || 'claude';
  return (
    <>
      <Field label="Name"><input value={d.name || ''} onChange={(e) => set({ name: e.target.value })} /></Field>
      <Field label="Question for the council"><textarea rows={5} value={d.question || ''} onChange={(e) => set({ question: e.target.value })} placeholder="What should the council decide?" /></Field>
      <div className="field"><span>Members (2 to 4): provider · model · effort</span>
        {members.map((m, i) => (
          <div className="member" key={i} style={{ '--c': PROVIDERS[m]?.color }}>
            <div className="member-top">
              <span className="m-letter">{'ABCD'[i]}</span>
              <ProviderSelect value={m} onChange={(v) => setProvider(i, v)} short />
              <button className="ghost" disabled={members.length <= 2} onClick={() => remove(i)} title="Remove member">✕</button>
            </div>
            <div className="member-sub">
              <ModelPicker key={m} provider={m} value={at(d.models, i)} onChange={(v) => { setAt('models', i, v); }} />
              <EffortPicker provider={m} model={at(d.models, i)} value={at(d.efforts, i)} onChange={(v) => setAt('efforts', i, v)} />
            </div>
          </div>
        ))}
        {members.length < 4 && <button className="ghost" onClick={() => set({ members: [...members, 'claude'], models: [...members.map((_, j) => at(d.models, j)), ''], efforts: [...members.map((_, j) => at(d.efforts, j)), ''] })}>+ Add member</button>}
      </div>
      <div className="field"><span>Chair (writes the decision): provider · model · effort</span>
        <div className="member" style={{ '--c': PROVIDERS[chair]?.color }}>
          <div className="member-top"><span className="m-letter">★</span><ProviderSelect value={chair} onChange={(v) => set({ chairman: v, chairModel: '', chairEffort: '' })} short /></div>
          <div className="member-sub">
            <ModelPicker key={chair} provider={chair} value={d.chairModel || ''} onChange={(v) => set({ chairModel: v })} />
            <EffortPicker provider={chair} model={d.chairModel || ''} value={d.chairEffort || ''} onChange={(v) => set({ chairEffort: v })} />
          </div>
        </div>
      </div>
      <Field label="Debate rounds">
        <select value={d.rounds || 1} onChange={(e) => set({ rounds: Number(e.target.value) })}>
          <option value={1}>1 (independent answers)</option><option value={2}>2 (one rebuttal)</option><option value={3}>3 (two rebuttals)</option>
        </select>
      </Field>
      <p className="hint">Calls per decision: {members.length * (d.rounds || 1) + 1} ({members.length} members × {d.rounds || 1} rounds + chair).</p>
    </>
  );
}

function Transcript({ t }) {
  const rounds = (t || []).filter((r) => r.round !== 'decision');
  if (!rounds.length) return null;
  return (
    <div className="transcript">
      {rounds.map((r) => (
        <details key={r.round} className="round" open={rounds.length === 1}>
          <summary>Round {r.round}</summary>
          {r.answers.map((a, i) => (
            <div key={i} className="tr-ans" style={{ '--c': PROVIDERS[a.provider]?.color }}>
              <div className="tr-lbl">{a.label}</div>
              <div className="out">{a.text}</div>
            </div>
          ))}
        </details>
      ))}
    </div>
  );
}

function OutputPanel({ s, type }) {
  if (!s?.status || s.status === 'idle' || s.status === 'ready') return null;
  const hist = s.history || [];
  return (
    <div className="outpanel">
      <div className="out-head">
        <StatusPill s={s} />
        {s.usage && <span className="muted">{fmtTok(s.usage.in)} in · {fmtTok(s.usage.out)} out</span>}
        <div className="spacer" />
        {s.output && <button className="ghost" onClick={() => navigator.clipboard?.writeText(s.output)}>Copy</button>}
      </div>
      {s.error && s.status === 'error' && <div className="out err">{s.error}</div>}
      {s.status === 'resting' && <p className="hint warn">{s.limit ? 'Out of quota' : 'Its last turn failed'}: {String(s.error || '').slice(0, 300)}<br />It retries at {s.restUntil ? hhmm(s.restUntil) : '?'} with the same messages. Wake now retries right away.</p>}
      {s.status === 'sleeping' && s.wakeAt && <p className="hint">Scheduled its next turn for {hhmm(s.wakeAt)}. A message wakes it earlier.</p>}
      {s.unparsed && <p className="hint warn">Its last answer was not in the expected format: kept as its work, no messages sent.</p>}
      {s.summary && <div className="out-title">Last turn: {s.summary}</div>}
      {s.transcript && <Transcript t={s.transcript} />}
      {s.output && <><div className="out-title">{type === 'result' ? 'Deliverables received' : s.transcript ? 'Decision' : 'Current work'}</div><div className="out">{s.output}</div></>}
      {hist.length > 0 && (
        <details className="round">
          <summary>Turn history ({hist.length})</summary>
          {hist.slice().reverse().map((h, i) => (
            <div key={`${h.turn}-${h.at}-${i}`} className="tr-ans" style={{ '--c': '#6b7385' }}>
              <div className="tr-lbl">Turn {h.turn} · {new Date(h.at).toLocaleTimeString()} · {h.status}</div>
              <div className="out"><b>{h.summary}</b>
                {h.received?.length ? `\n\nReceived:\n${h.received.map((m) => `• ${m.from}: ${m.text.slice(0, 300)}`).join('\n')}` : ''}
                {h.sent?.length ? `\n\nSent:\n${h.sent.map((m) => `• to ${m.to}: ${m.text.slice(0, 300)}`).join('\n')}` : ''}
              </div>
            </div>
          ))}
        </details>
      )}
    </div>
  );
}

function AgentControls({ node, s, onWake, onMessage, onForget, onRestart }) {
  const [text, setText] = useState('');
  const [note, setNote] = useState('');
  const send = async () => {
    const t = text.trim();
    if (!t) return;
    const j = await onMessage(node.id, t);
    if (j?.error) setNote(j.error); else { setText(''); setNote('Sent. It wakes up to read it.'); setTimeout(() => setNote(''), 3000); }
  };
  const working = s?.status === 'working';
  return (
    <div className="agent-ctl">
      <Activity s={s} long />
      <Field label={`Message ${nodeLabel(node)} as the founder`}>
        <textarea rows={2} value={text} onChange={(e) => setText(e.target.value)} placeholder="e.g. Focus on European labs first"
          onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); } }} />
      </Field>
      <div className="row-btns">
        <button className="primary" onClick={send} disabled={!text.trim()}>✉ Send</button>
        <button onClick={async () => { const j = await onWake(node.id); setNote(j?.error || ''); }} disabled={working} title="Give it a turn now, even without new messages">⏵ Wake now</button>
        <button className={isQuiet(s) ? 'warn-btn' : ''} onClick={async () => {
          if (working && !window.confirm(`Restart ${nodeLabel(node)}?${s?.activity ? `\n\nNow: ${activityText(s.activity)}${s.activity.tool ? '\n(it is running a command: it is probably busy, not stuck)' : ''}` : ''}\n\nIts current turn is stopped and it starts again on a new conversation. Its messages and journal are kept.`)) return;
          const j = await onRestart(node.id); setNote(j?.error || 'Restarting…'); if (!j?.error) setTimeout(() => setNote(''), 3000);
        }} title="Stop its current turn (stuck?) and start it again on a new conversation. Messages and journal are kept.">↻ Restart</button>
        {node.type === 'agent' && <button className="ghost" onClick={() => { if (window.confirm(`Erase ${nodeLabel(node)}'s memory (its conversation and journal)? Its next turn starts fresh.`)) onForget(node.id); }} title="Erase its memory">Forget memory</button>}
      </div>
      {note && <p className="hint">{note}</p>}
    </div>
  );
}

function TimeoutField({ d, set }) {
  const { timeoutHours } = useContext(RunCtx); // the default, from config.json
  if (d.provider === 'mock') return null;
  return (
    <Field label="Timeout (hours per turn)">
      <input type="number" min="0" max="596" step="any" value={d.timeoutHours ?? timeoutHours} placeholder={`${timeoutHours} (default)`}
        onChange={(e) => set({ timeoutHours: e.target.value })} title="A turn that lasts longer is stopped. Applies from the agent's next turn. Empty: the default." />
    </Field>
  );
}
function DepartmentField({ d, set }) {
  const { departments } = useContext(RunCtx);
  return (
    <Field label="Department (optional)">
      <input list="dept-list" value={d.department || ''} onChange={(e) => set({ department: e.target.value })} placeholder="e.g. Marketing" />
      <datalist id="dept-list">{departments.map((x) => <option key={x} value={x} />)}</datalist>
    </Field>
  );
}
const isAbs = (p) => /^([a-zA-Z]:[\\/]|\\\\|\/)/.test(String(p || '').trim().replace(/^"/, ''));
const fmtSize = (n) => (n == null ? '' : n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(0)} KB` : `${(n / 1048576).toFixed(1)} MB`);
function FileFields({ d, set, bind }) {
  const { files, filesFolder, refreshFiles } = useContext(RunCtx);
  const source = d.source || (isAbs(d.file) ? 'path' : 'company');
  const [info, setInfo] = useState(null);
  const [busy, setBusy] = useState('');
  const upRef = useRef(null);
  const check = useCallback((ref) => {
    if (!ref) { setInfo(null); return; }
    fetch(`/api/files/info?ref=${encodeURIComponent(ref)}`).then((r) => r.json()).then(setInfo).catch(() => setInfo(null));
  }, []);
  useEffect(() => { check(d.file); }, [d.file, check]);
  const upload = async (e) => {
    const f = e.target.files?.[0];
    e.target.value = '';
    if (!f) return;
    setBusy(`uploading ${f.name}…`);
    try {
      const j = await fetch(`/api/files/upload?name=${encodeURIComponent(f.name)}`, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: f }).then((r) => r.json());
      if (j.error) throw new Error(j.error);
      await refreshFiles();
      set({ file: j.name, source: 'company', name: d.name || j.name });
      setBusy('');
    } catch (err) { setBusy(`Upload failed: ${err.message}`); }
  };
  return (
    <>
      <Field label="Name"><input {...bind('name')} placeholder="e.g. Sales data" /></Field>
      <div className="field"><span>Source</span>
        <div className="seg">
          <button className={source === 'company' ? 'on' : ''} onClick={() => set({ source: 'company', file: isAbs(d.file) ? '' : d.file })}>Company folder</button>
          <button className={source === 'path' ? 'on' : ''} onClick={() => set({ source: 'path', file: isAbs(d.file) ? d.file : '' })}>Path on this PC</button>
        </div>
      </div>
      {source === 'company' ? (
        <Field label="File">
          <div className="custom-model">
            <select value={d.file || ''} onChange={(e) => set({ file: e.target.value, name: d.name || e.target.value })}>
              <option value="">Choose a file…</option>
              {files.map((f) => <option key={f.name} value={f.name}>{f.name} · {fmtSize(f.size)}</option>)}
              {d.file && !files.some((f) => f.name === d.file) && <option value={d.file}>{d.file} (missing)</option>}
            </select>
            <button className="ghost" title="Refresh the list" onClick={refreshFiles}>↻</button>
            <button className="ghost" title="Copy a file into the company folder" onClick={() => upRef.current?.click()}>Upload…</button>
            <input type="file" ref={upRef} hidden onChange={upload} />
          </div>
        </Field>
      ) : (
        <Field label="File or folder path">
          <input value={d.file || ''} placeholder={'C:\\Users\\you\\Documents\\report.pdf'} onChange={(e) => set({ file: e.target.value.trim().replace(/^"(.*)"$/, '$1') })} />
        </Field>
      )}
      {busy && <p className="hint">{busy}</p>}
      {d.file && info && (info.error
        ? <p className="hint warn">{info.error}</p>
        : <p className="hint ok">✓ {info.isDir ? `Folder, ${info.entries} items` : `${(info.ext || 'file').toUpperCase()}, ${fmtSize(info.size)}${info.text ? ', text' : ''}`}<br /><code>{info.path}</code></p>)}
      <Field label="How agents get it">
        <select value={d.share || 'auto'} onChange={(e) => set({ share: e.target.value })}>
          <option value="auto">Auto: small text files pasted, anything else by path</option>
          <option value="content">Paste the content (text files)</option>
          <option value="path">Path only: the agent opens it itself</option>
        </select>
      </Field>
      <DepartmentField d={d} set={set} />
      <p className="hint">Any file type or folder (PDF, images, Excel, Word…). Boxes linked to this one get read access to it and open it with their own tools (Claude and Gemini via --add-dir, GPT can read any file in its read-only sandbox; images are also attached for GPT).<br />Company folder: <code>{filesFolder || 'data/company'}</code></p>
    </>
  );
}

// ---------- workspace file tree (top of right pane) ----------
const FILE_TONE = {
  html: '#f59e0b', htm: '#f59e0b', css: '#60a5fa', svg: '#f472b6',
  js: '#eab308', mjs: '#eab308', jsx: '#38bdf8', ts: '#38bdf8', tsx: '#38bdf8',
  py: '#4ade80', go: '#22d3ee', rs: '#fb923c', c: '#94a3b8', h: '#94a3b8', cpp: '#94a3b8', java: '#f97316', sh: '#a3e635', ps1: '#60a5fa',
  json: '#34d399', csv: '#34d399', tsv: '#34d399', yml: '#a78bfa', yaml: '#a78bfa', toml: '#a78bfa', xml: '#a78bfa', sql: '#38bdf8',
  md: '#c084fc', markdown: '#c084fc', txt: '#9ca3af', log: '#9ca3af', pdf: '#f87171',
  png: '#f472b6', jpg: '#f472b6', jpeg: '#f472b6', gif: '#f472b6', webp: '#f472b6', ico: '#f472b6',
};
function fileTone(name) {
  const i = String(name || '').lastIndexOf('.');
  return i > 0 ? (FILE_TONE[name.slice(i + 1).toLowerCase()] || '#8a92a0') : '#8a92a0';
}
function countFiles(entries) {
  let n = 0;
  for (const e of entries || []) {
    if (e.type === 'file') n++;
    else if (e.children) n += countFiles(e.children);
  }
  return n;
}
function filterTree(entries, q, lazyMap) {
  if (!q) return entries;
  const out = [];
  for (const e of entries || []) {
    const matchSelf = e.name.toLowerCase().includes(q);
    if (e.type === 'file') {
      if (matchSelf) out.push(e);
    } else {
      const kids = e.lazy ? (lazyMap[e.path] || []) : (e.children || []);
      const filteredKids = filterTree(kids, q, lazyMap);
      if (matchSelf || filteredKids.length) out.push({ ...e, lazy: e.lazy && !filteredKids.length && !lazyMap[e.path], children: matchSelf && !filteredKids.length ? kids : filteredKids });
    }
  }
  return out;
}
function FolderSvg({ open }) {
  return open ? (
    <svg className="ws-ico" viewBox="0 0 16 16" aria-hidden="true">
      <path d="M1.5 3.5A1.5 1.5 0 0 1 3 2h3.1l1.4 1.5H13A1.5 1.5 0 0 1 14.5 5v1H3.2L1.5 12.2V3.5zm.5 9.5 1.6-6h11.3l-1.5 5.6a1 1 0 0 1-1 .7H2.5a.6.6 0 0 1-.5-.3z" fill="currentColor" />
    </svg>
  ) : (
    <svg className="ws-ico" viewBox="0 0 16 16" aria-hidden="true">
      <path d="M1.5 3.5A1.5 1.5 0 0 1 3 2h3.1l1.4 1.5H13A1.5 1.5 0 0 1 14.5 5v7.5A1.5 1.5 0 0 1 13 14H3a1.5 1.5 0 0 1-1.5-1.5v-9z" fill="currentColor" />
    </svg>
  );
}
function FileSvg({ color }) {
  return (
    <svg className="ws-ico" viewBox="0 0 16 16" style={{ color }} aria-hidden="true">
      <path d="M3.5 1.5A1.5 1.5 0 0 1 5 0h4.6L13 3.4V14.5A1.5 1.5 0 0 1 11.5 16h-6.5A1.5 1.5 0 0 1 3.5 14.5v-13zM9 1.5V4h2.5L9 1.5z" fill="currentColor" opacity="0.88" />
    </svg>
  );
}
function WorkspaceTree({ companyId, nodes, refreshKey, working, open, setOpen, height, setHeight }) {
  const [data, setData] = useState(null);
  const [folder, setFolder] = useState('');
  const [expanded, setExpanded] = useState({});
  const [lazyMap, setLazyMap] = useState({});
  const [loadingDir, setLoadingDir] = useState({});
  const [query, setQuery] = useState('');
  const [err, setErr] = useState('');
  const expandedRef = useRef(expanded);
  expandedRef.current = expanded;
  const lazyMapRef = useRef(lazyMap);
  lazyMapRef.current = lazyMap;
  const reqSeq = useRef(0);

  const shellFoldersKey = useMemo(() => [...new Set(
    (nodes || []).filter((n) => n.type === 'agent' && n.data?.shell !== 'off' && n.data?.shellFolder?.trim()).map((n) => n.data.shellFolder.trim()),
  )].sort().join('|'), [nodes]);

  const load = useCallback(async (pickedFolder = folder) => {
    if (!companyId) return;
    const seq = ++reqSeq.current;
    const j = await api.workspace(companyId, pickedFolder);
    if (seq !== reqSeq.current) return;
    if (j?.error) { setErr(j.error); return; }
    setErr('');
    setData(j);
    const activeFolder = j.folder || pickedFolder;
    const toFetch = new Set();
    const collectLazy = (list) => {
      for (const e of list || []) {
        if (e.type !== 'dir') continue;
        if (e.lazy && expandedRef.current[e.path]) {
          toFetch.add(e.path);
          if (lazyMapRef.current[e.path]) collectLazy(lazyMapRef.current[e.path]);
        } else if (e.children) {
          collectLazy(e.children);
        }
      }
    };
    collectLazy(j.entries);
    if (toFetch.size) {
      const res = await Promise.all([...toFetch].map(async (p) => [p, await api.workspace(companyId, activeFolder, p)]));
      if (seq !== reqSeq.current) return;
      setLazyMap((prev) => {
        const next = { ...prev };
        for (const [p, r] of res) if (r && !r.error) next[p] = r.entries || [];
        return next;
      });
    }
  }, [companyId, folder]);

  useEffect(() => {
    if (!companyId) return;
    load(folder);
  }, [companyId, folder, refreshKey, load]);

  useEffect(() => {
    if (!companyId) return undefined;
    const t = setTimeout(() => load(folder), 700);
    return () => clearTimeout(t);
  }, [shellFoldersKey, companyId, folder, load]);

  useEffect(() => {
    if (!companyId || !open || !working) return undefined;
    const iv = setInterval(() => load(folder), 4000);
    return () => clearInterval(iv);
  }, [companyId, open, working, folder, load]);

  useEffect(() => {
    if (!companyId || !open) return undefined;
    const onFocus = () => load(folder);
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [companyId, open, folder, load]);

  const activeFolder = data?.folder || folder;
  const folders = data?.folders || [];
  const entries = data?.entries || [];
  const totalFiles = useMemo(() => countFiles(entries), [entries]);
  const q = query.trim().toLowerCase();
  const visible = useMemo(() => (q ? filterTree(entries, q, lazyMap) : entries), [entries, q, lazyMap]);

  const toggleDir = async (entry) => {
    const nextOpen = !expanded[entry.path];
    setExpanded((m) => ({ ...m, [entry.path]: nextOpen }));
    if (nextOpen && entry.lazy && !lazyMap[entry.path] && !loadingDir[entry.path]) {
      setLoadingDir((m) => ({ ...m, [entry.path]: true }));
      const r = await api.workspace(companyId, activeFolder, entry.path);
      setLoadingDir((m) => ({ ...m, [entry.path]: false }));
      if (r && !r.error) setLazyMap((m) => ({ ...m, [entry.path]: r.entries || [] }));
    }
  };

  const reveal = async (ev, relPath = '', isFile = false) => {
    ev.preventDefault();
    ev.stopPropagation();
    if (!companyId) return;
    const j = await api.workspaceOpen(companyId, { folder: activeFolder, path: relPath, reveal: isFile });
    if (j?.error) setErr(j.error);
  };

  const startResize = (ev) => {
    ev.preventDefault();
    const y0 = ev.clientY, h0 = height;
    const move = (e) => setHeight(Math.max(96, Math.min(window.innerHeight * 0.65, h0 + (e.clientY - y0))));
    const up = () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); };
    window.addEventListener('pointermove', move); window.addEventListener('pointerup', up);
  };

  const renderNodes = (list, depth = 0) => list.map((e) => {
    const pad = { paddingLeft: 10 + depth * 14 };
    if (e.type === 'dir') {
      const kids = e.lazy ? (lazyMap[e.path] || []) : (e.children || []);
      const isOpen = (q && kids.length > 0) || !!expanded[e.path];
      const busy = !!loadingDir[e.path];
      return (
        <React.Fragment key={e.path}>
          <div className={`ws-row ws-dir ${e.lazy && !isOpen ? 'is-lazy' : ''}`} style={pad} onClick={() => toggleDir(e)} title={e.path}>
            <span className="ws-caret">{isOpen ? '▾' : '▸'}</span>
            <FolderSvg open={isOpen} />
            <span className="ws-name">{e.name}</span>
            {busy && <span className="ws-meta">…</span>}
            <button className="ghost ws-reveal" title="Open folder in Explorer" onClick={(ev) => reveal(ev, e.path, false)}>↗</button>
          </div>
          {isOpen && !busy && (kids.length > 0 ? renderNodes(kids, depth + 1) : <div className="ws-empty-dir" style={{ paddingLeft: 28 + depth * 14 }}>(empty)</div>)}
        </React.Fragment>
      );
    }
    const href = workspaceFileUrl(companyId, activeFolder, e.path);
    const tip = `${e.path}\n${fmtSize(e.size)}${e.mtime ? ` · ${new Date(e.mtime).toLocaleString()}` : ''}\nClick to open in a new tab`;
    return (
      <div key={e.path} className="ws-row ws-file" style={pad}>
        <a className="ws-link" href={href} target="_blank" rel="noopener noreferrer" title={tip}>
          <span className="ws-caret" />
          <FileSvg color={fileTone(e.name)} />
          <span className="ws-name">{e.name}</span>
          <span className="ws-meta">{fmtSize(e.size)}</span>
        </a>
        <button type="button" className="ghost ws-reveal" title="Reveal in folder" onClick={(ev) => reveal(ev, e.path, true)}>↗</button>
      </div>
    );
  });

  return (
    <section className={`ws-pane ${open ? '' : 'closed'}`}>
      <div className="ws-head">
        <button className="ghost ws-toggle" onClick={() => setOpen(!open)} title={open ? 'Collapse workspace' : 'Expand workspace'}>
          <span>{open ? '▾' : '▸'}</span>
          <span className="ws-title">Workspace</span>
          {totalFiles > 0 && <span className="ws-count">{totalFiles}</span>}
        </button>
        {open && folders.length > 1 && (
          <select className="ws-folder" value={activeFolder} onChange={(e) => { setFolder(e.target.value); setExpanded({}); setLazyMap({}); }} title="Workspace folder">
            {folders.map((f) => <option key={f} value={f}>{f}</option>)}
          </select>
        )}
        <div className="spacer" />
        <button className="ghost ws-btn" onClick={() => load(folder)} title="Refresh workspace files" disabled={!companyId}>↻</button>
        <button className="ghost ws-btn" onClick={(ev) => reveal(ev, '', false)} title={data?.path ? `Open lab folder (${data.path})` : 'Open lab folder'} disabled={!companyId}>↗</button>
      </div>
      {open && (
        <>
          {totalFiles > 12 && (
            <input className="ws-search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Filter files…" />
          )}
          <div className="ws-tree" style={{ height }}>
            {err && <div className="ws-empty warn">{err}</div>}
            {!err && visible.length > 0 && renderNodes(visible, 0)}
            {!err && !visible.length && (
              <div className="ws-empty">
                {q ? 'No matching files.' : 'No files in the lab folder yet.'}
                {!q && activeFolder && <div className="ws-sub"><code>{activeFolder}</code></div>}
              </div>
            )}
            {data?.truncated && <div className="ws-trunc">Some entries omitted (large workspace)</div>}
          </div>
          <div className="ws-resize" onPointerDown={startResize} title="Drag to resize" />
        </>
      )}
    </section>
  );
}

function Inspector({ node, s, update, onDelete, onShowBrowser, onWake, onMessage, onForget, onRestart }) {
  if (!node) {
    return (
      <aside className="inspector empty">
        <h3>How it works</h3>
        <ol>
          <li><b>Agent</b> boxes are autonomous employees. Each one works in its own endless loop of turns, remembers what it did, and can schedule its own follow-ups.</li>
          <li><b>Links</b> are two-way channels: linked boxes can message each other. An agent wakes up when it gets a message, or keeps going when it has more to do.</li>
          <li><b>Goal</b> boxes hold the mission. When you start, the agents linked to a goal begin.</li>
          <li><b>Council</b> boxes make 2 to 4 models debate whatever they are sent, then send the decision back.</li>
          <li><b>Output</b> boxes keep the deliverables agents send them.</li>
          <li><b>File</b> boxes give linked boxes access to a file or folder.</li>
        </ol>
        <p>The company runs until you press <b>Stop</b>, even with this page closed, and carries on after a restart. Agents out of quota rest and retry later.</p>
        <p>Agents write to you in the <b>Messages</b> tab under the canvas. You can message any of them at any time.</p>
        <p>Your companies are listed on the left. Each one keeps its own agents, memory, messages and browser logins, and several can run at the same time. Double-click a name to rename it.</p>
        <p>Ask the <b>Assistant</b> to build or change the company: "add a marketing department of 4 people".</p>
      </aside>
    );
  }
  const d = node.data;
  const set = (patch) => update(node.id, patch);
  const bind = (k) => ({ value: d[k] || '', onChange: (e) => set({ [k]: e.target.value }) });
  return (
    <aside className="inspector">
      <div className="ins-head">
        <span className="kicker" style={{ '--c': colorOf(node) }}>{node.type === 'result' ? 'OUTPUT' : node.type.toUpperCase()}</span>
        <div className="spacer" />
        <button className="ghost danger" onClick={() => onDelete(node.id)}>Delete</button>
      </div>
      {node.type === 'goal' && (
        <>
          <Field label="Title"><input {...bind('title')} /></Field>
          <Field label="Mission / problem"><textarea rows={9} {...bind('text')} /></Field>
          <p className="hint">Every agent and council receives all goals as the company mission. Agents and councils linked to a goal start first.</p>
        </>
      )}
      {node.type === 'agent' && (
        <>
          <Field label="Name"><input {...bind('name')} /></Field>
          <Field label="Role"><input {...bind('role')} placeholder="e.g. Head of Product" /></Field>
          <DepartmentField d={d} set={set} />
          <Field label="Provider"><ProviderSelect value={d.provider} onChange={(v) => set({ provider: v, model: '', effort: '' })} /></Field>
          <div className="row2">
            <Field label="Model"><ModelPicker key={d.provider} provider={d.provider} value={d.model || ''} onChange={(v) => set({ model: v })} /></Field>
            <Field label="Effort"><EffortPicker provider={d.provider} model={d.model || ''} value={d.effort || ''} onChange={(v) => set({ effort: v })} /></Field>
          </div>
          <CatalogNote provider={d.provider} />
          <TimeoutField d={d} set={set} />
          <Field label="Browser">
            <div className="custom-model">
              <select value={browserMode(d)} onChange={(e) => set({ browser: e.target.value })} disabled={d.provider === 'mock'}>
                <option value="own">Own browser (its own profile, live view)</option>
                <option value="off">Off</option>
              </select>
              {browserMode(d) !== 'off' && <button className="ghost" onClick={() => onShowBrowser(node.id)} title="Show this agent's browser">🌐 Show</button>}
            </div>
          </Field>
          <ShellFields d={d} set={set} />
          <Field label="Instructions"><textarea rows={8} {...bind('instructions')} placeholder="What this agent is responsible for, who it should talk to, when its job is done" /></Field>
        </>
      )}
      {node.type === 'council' && <><CouncilFields d={d} set={set} /><DepartmentField d={d} set={set} /></>}
      {node.type === 'result' && <Field label="Name"><input {...bind('name')} /></Field>}
      {node.type === 'file' && <FileFields d={d} set={set} bind={bind} />}
      {(node.type === 'agent' || node.type === 'council') && <AgentControls node={node} s={s} onWake={onWake} onMessage={onMessage} onForget={onForget} onRestart={onRestart} />}
      <OutputPanel s={s} type={node.type} />
    </aside>
  );
}

// ---------- assistant ----------
function Rich({ text }) {
  // tiny markdown: **bold** and `code`, line breaks kept by CSS
  const parts = String(text || '').split(/(\*\*[^*]+\*\*|`[^`]+`)/g);
  return parts.map((p, i) => (p.startsWith('**') && p.endsWith('**') ? <b key={i}>{p.slice(2, -2)}</b>
    : p.startsWith('`') && p.endsWith('`') ? <code key={i}>{p.slice(1, -1)}</code> : <React.Fragment key={i}>{p}</React.Fragment>));
}
const EXAMPLES = [
  'Make me a simple company selling T-shirts online',
  'Add a marketing department of 4 people',
  'Add a council of 3 models to review the T-shirt designs',
  'What did the CEO decide in the last run?',
  'What was the sales volume yesterday?',
];
const isFounderMsg = (m) => m.to.id === 'founder' || m.from.id === 'founder';
function MessagesView({ messages, actors, onSend, onSelect, showAll, setShowAll }) {
  const [to, setTo] = useState('');
  const [text, setText] = useState('');
  const [note, setNote] = useState('');
  const listRef = useRef(null);
  const target = actors.find((a) => a.id === to) || actors[0];
  const shown = showAll ? messages : messages.filter(isFounderMsg);
  useEffect(() => { if (listRef.current) listRef.current.scrollTop = listRef.current.scrollHeight; }, [shown.length, showAll]);
  const send = async () => {
    if (!text.trim() || !target) return;
    const j = await onSend(target.id, text.trim());
    if (j?.error) setNote(j.error); else { setText(''); setNote(''); }
  };
  const colorFor = (id) => { const a = actors.find((x) => x.id === id); return a ? colorOf(a) : '#8B6CF6'; };
  return (
    <>
      <div className="dock-list" ref={listRef}>
        {!shown.length && <div className="dock-empty"><p>{showAll ? 'No messages yet.' : 'Your agents write to you here when they need you: a decision only you can take, a login, a finished result. Write to any agent or council below, any time.'}</p></div>}
        {shown.map((m) => (
          <div key={m.id} className={`feed ${m.from.id === 'founder' ? 'from-founder' : ''} ${m.to.id === 'founder' ? 'to-founder' : ''} k-${m.kind}`}>
            <div className="feed-head">
              <button className="ghost who" style={{ '--c': colorFor(m.from.id) }} onClick={() => m.from.id !== 'founder' && onSelect(m.from.id)}>{m.from.name}</button>
              <span className="muted">→</span>
              <button className="ghost who" style={{ '--c': colorFor(m.to.id) }} onClick={() => m.to.id !== 'founder' && onSelect(m.to.id)}>{m.to.name}</button>
              {m.kind !== 'message' && <span className="feed-kind">{m.kind}</span>}
              <span className="muted feed-time">{new Date(m.at).toLocaleTimeString()}</span>
            </div>
            <details className="feed-body" open={m.text.length < 400 || m.to.id === 'founder'}>
              <summary>{m.text.length < 400 || m.to.id === 'founder' ? '' : m.text.slice(0, 220) + '…'}</summary>
              <div className="msg-body"><Rich text={m.text} /></div>
            </details>
          </div>
        ))}
      </div>
      <div className="dock-input">
        <label className="show-all" title="Also show what the agents say to each other"><input type="checkbox" checked={showAll} onChange={(e) => setShowAll(e.target.checked)} /> all</label>
        <select value={target?.id || ''} onChange={(e) => setTo(e.target.value)} title="Recipient">
          {actors.map((a) => <option key={a.id} value={a.id}>To: {nodeLabel(a)}</option>)}
        </select>
        <textarea rows={2} value={text} placeholder={target ? `Message ${nodeLabel(target)} as the founder (Enter to send)` : 'Add an agent first'}
          onChange={(e) => setText(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); } }} />
        <button className="primary" onClick={send} disabled={!text.trim() || !target}>Send</button>
      </div>
      {note && <p className="hint warn pad">{note}</p>}
    </>
  );
}

function AssistantDock({ onSent, open, height, chat, setChat, setOpen, setHeight, nodes, edges, run, onApply, onUndo, canUndo, onRun, running, tab, setTab, messages, onFounderMessage, onSelect, companyStatus, showAll, setShowAll, unread, companyId }) {
  const chatKey = `${CHAT_STORE}:${companyId}`; // one assistant conversation per company
  const [msgs, setMsgs] = useState(() => { try { return JSON.parse(localStorage.getItem(chatKey)) || []; } catch { return []; } });
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(null);
  const abortRef = useRef(null), listRef = useRef(null), inputRef = useRef(null);
  const [glow, setGlow] = useState(true); // highlighted for a moment when the app opens
  useEffect(() => { const t = setTimeout(() => setGlow(false), 4000); return () => clearTimeout(t); }, []);
  useEffect(() => { if (open && tab === 'assistant') setTimeout(() => inputRef.current?.focus(), 50); }, [open, tab]);
  useTick(!!busy);
  useEffect(() => { if (companyId) try { localStorage.setItem(chatKey, JSON.stringify(msgs.slice(-60))); } catch {} }, [msgs]);
  useEffect(() => { if (listRef.current) listRef.current.scrollTop = listRef.current.scrollHeight; }, [msgs, busy, open]);

  const send = async (text) => {
    const message = String(text ?? input).trim();
    if (!message || busy) return;
    setInput('');
    onSent?.();
    const history = msgs;
    setMsgs((m) => [...m, { role: 'user', text: message, at: Date.now() }]);
    const ac = new AbortController();
    abortRef.current = ac;
    const t0 = Date.now(), who = providerLabel(chat.provider);
    setBusy({ phase: `${who} is thinking`, t0 });
    try {
      const res = await runAssistant({ message, history, nodes, edges, run, messages, companyStatus, companyId, ...chat, signal: ac.signal, onPhase: (phase) => setBusy({ phase, t0 }) });
      const applied = res.actions.length ? onApply(res.actions) : null;
      setMsgs((m) => [...m, {
        role: 'assistant', text: res.reply || (applied?.changed ? 'Done.' : '(no answer)'), at: Date.now(), by: `${who}${chat.model ? ' ' + chat.model : ''}`,
        reads: res.reads, applied: applied && { text: applied.text, errors: applied.errors, key: applied.key }, suggestRun: applied?.suggestRun,
      }]);
    } catch (e) {
      setMsgs((m) => [...m, { role: 'assistant', error: e.name === 'AbortError' ? 'Stopped' : e.message, at: Date.now() }]);
    } finally { setBusy(null); abortRef.current = null; }
  };
  const undo = (i, key) => { if (onUndo(key)) setMsgs((m) => m.map((x, j) => (j === i ? { ...x, applied: { ...x.applied, undone: true } } : x))); };
  const startResize = (ev) => {
    ev.preventDefault();
    const y0 = ev.clientY, h0 = height;
    const move = (e) => setHeight(Math.max(140, Math.min(window.innerHeight * 0.75, h0 + (y0 - e.clientY))));
    const up = () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); };
    window.addEventListener('pointermove', move); window.addEventListener('pointerup', up);
  };

  return (
    <section className={`dock ${open ? '' : 'closed'} ${glow && open && tab === 'assistant' ? 'glow' : ''}`} style={open ? { height } : undefined} onPointerDown={() => glow && setGlow(false)}>
      {open && <div className="dock-resize" onPointerDown={startResize} title="Drag to resize" />}
      <div className="dock-head">
        <button className="ghost dock-title" onClick={() => setOpen(!open)} title={open ? 'Collapse' : 'Expand'}>{open ? '▾' : '▸'}</button>
        <div className="dock-tabs">
          <button className={tab === 'messages' ? 'on' : ''} onClick={() => { setTab('messages'); setOpen(true); }}>✉ Messages{unread ? <span className="badge">{unread}</span> : null}</button>
          <button className={tab === 'assistant' ? 'on' : ''} onClick={() => { setTab('assistant'); setOpen(true); }}>✦ Assistant</button>
        </div>
        {open && tab === 'assistant' && (
          <div className="dock-llm" style={{ '--c': PROVIDERS[chat.provider]?.color }}>
            <ProviderSelect value={chat.provider} onChange={(v) => setChat({ provider: v, model: '', effort: '' })} short />
            <ModelPicker key={chat.provider} provider={chat.provider} value={chat.model} onChange={(v) => setChat({ ...chat, model: v })} />
            <EffortPicker provider={chat.provider} model={chat.model} value={chat.effort} onChange={(v) => setChat({ ...chat, effort: v })} />
            {chat.provider !== 'mock' && (
              <label className="dock-web" title="Let the assistant use its own web browser (visible in the 🌐 Browsers panel, entry 'Assistant')">
                <input type="checkbox" checked={chat.browser !== 'off'} onChange={(e) => setChat({ ...chat, browser: e.target.checked ? 'own' : 'off' })} /> 🌐 Web
              </label>
            )}
          </div>
        )}
        <div className="spacer" />
        {open && tab === 'assistant' && msgs.length > 0 && <button className="ghost" onClick={() => setMsgs([])} disabled={!!busy}>Clear chat</button>}
      </div>
      {open && tab === 'messages' && <MessagesView messages={messages} actors={nodes.filter((n) => n.type === 'agent' || n.type === 'council')} onSend={onFounderMessage} onSelect={onSelect} showAll={showAll} setShowAll={setShowAll} />}
      {open && tab === 'assistant' && (
        <>
          <div className="dock-list" ref={listRef}>
            {!msgs.length && (
              <div className="dock-empty">
                <p>Ask me to build or change the company, or ask about it. I answer from the canvas, the agents' work and messages, past runs, the quotas, the files in the company folder{chat.browser !== 'off' && chat.provider !== 'mock' ? ', and the web (with my own browser)' : ''}.</p>
                <div className="examples">{EXAMPLES.map((x) => <button key={x} className="ghost" onClick={() => send(x)}>{x}</button>)}</div>
              </div>
            )}
            {msgs.map((m, i) => (
              <div key={i} className={`msg ${m.role}`}>
                {m.role === 'assistant' && m.by && <div className="msg-by">{m.by}{m.reads?.length ? ` · read ${m.reads.join(', ')}` : ''}</div>}
                {m.error ? <div className="msg-body err">{m.error}</div> : <div className="msg-body"><Rich text={m.text} /></div>}
                {m.applied?.text && (
                  <div className="msg-applied">
                    <span>{m.applied.undone ? 'Undone: ' : 'Applied: '}{m.applied.text}</span>
                    {!m.applied.undone && canUndo(m.applied.key) && <button className="ghost" onClick={() => undo(i, m.applied.key)}>Undo</button>}
                  </div>
                )}
                {m.applied?.errors?.length > 0 && <div className="msg-warn">Skipped: {m.applied.errors.join('; ')}</div>}
                {m.suggestRun && <button className="primary small" disabled={running} onClick={() => onRun()}>▶ Start company</button>}
              </div>
            ))}
            {busy && <div className="msg assistant"><div className="msg-body thinking">{busy.phase}… {Math.round((Date.now() - busy.t0) / 1000)}s</div></div>}
          </div>
          <div className="dock-input">
            <textarea ref={inputRef} className="assistant-input" rows={2} value={input} placeholder={msgs.length ? 'e.g. Add a marketing department of 4 people (Enter to send, Shift+Enter for a new line)' : 'Describe what company you want to build (Enter to send)'}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); } }} />
            {busy ? <button onClick={() => abortRef.current?.abort()}>■ Stop</button> : <button className="primary" onClick={() => send()} disabled={!input.trim()}>Send</button>}
          </div>
        </>
      )}
    </section>
  );
}

// ---------- agents' browsers ----------
const NAV_KEYS = ['Enter', 'Backspace', 'Tab', 'Escape', 'Delete', 'ArrowLeft', 'ArrowUp', 'ArrowRight', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown'];
function LiveView({ id, status, running, onWindow }) {
  const [tabs, setTabs] = useState([]);
  const [target, setTarget] = useState('');
  const [frame, setFrame] = useState(null);
  const [problem, setProblem] = useState('');
  const [urlText, setUrlText] = useState('');
  const [editing, setEditing] = useState(false);
  const imgRef = useRef(null), boxRef = useRef(null), queue = useRef(Promise.resolve()), wheel = useRef({ dx: 0, dy: 0, t: null });
  const alive = !!status?.alive;
  useEffect(() => {
    if (!alive) { setTabs([]); setTarget(''); return undefined; }
    let stop = false;
    const tick = () => fetch(`/api/browsers/tabs?id=${encodeURIComponent(id)}`).then((r) => r.json()).then((t) => { if (!stop) setTabs(Array.isArray(t) ? t : []); }).catch(() => {});
    tick();
    const iv = setInterval(tick, 1500);
    return () => { stop = true; clearInterval(iv); };
  }, [id, alive]);
  // a tab that opens (a login popup, a link opening a new window, the agent's new tab) is shown right away
  const seenTabs = useRef(null);
  useEffect(() => {
    const ids = tabs.map((t) => t.id);
    const prev = seenTabs.current || [];
    // new tabs next to known ones; if none is known, it's a new browser (reopened in a window): start from its first page
    const fresh = ids.some((x) => prev.includes(x)) ? tabs.filter((t) => !prev.includes(t.id)) : [];
    if (tabs.length) seenTabs.current = ids;
    if (fresh.length) { setTarget(fresh[fresh.length - 1].id); return; }
    if (tabs.length && !tabs.some((t) => t.id === target)) setTarget((tabs.find((t) => t.url !== 'about:blank') || tabs[0]).id);
  }, [tabs, target]);
  useEffect(() => {
    if (!alive || !target) { setFrame(null); return undefined; }
    setProblem('');
    const es = new EventSource(`/api/browsers/stream?id=${encodeURIComponent(id)}&target=${encodeURIComponent(target)}`);
    es.onmessage = (e) => { try { setFrame(JSON.parse(e.data)); } catch {} };
    es.addEventListener('problem', (e) => { try { setProblem(JSON.parse(e.data).error); } catch {} es.close(); });
    es.addEventListener('closed', () => es.close());
    return () => es.close();
  }, [id, target, alive]);
  const cur = tabs.find((t) => t.id === target);
  useEffect(() => { if (!editing) setUrlText(cur?.url && cur.url !== 'about:blank' ? cur.url : ''); }, [cur?.url, editing]);
  // inputs are sent one after the other so typed text keeps its order
  const send = (body) => {
    queue.current = queue.current.then(() => fetch('/api/browsers/input', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id, target, ...body }) })
      .then((r) => r.json()).then((j) => { if (j.error) setProblem(j.error); }).catch(() => {}));
  };
  const pos = (e) => { const r = imgRef.current.getBoundingClientRect(); return { x: (e.clientX - r.left) / r.width, y: (e.clientY - r.top) / r.height }; };
  const onDown = (e) => { e.preventDefault(); boxRef.current?.focus(); send({ type: 'click', ...pos(e), count: e.detail || 1 }); };
  const onWheel = (e) => {
    const p = pos(e), w = wheel.current;
    w.dx += e.deltaX; w.dy += e.deltaY;
    if (!w.t) w.t = setTimeout(() => { send({ type: 'wheel', ...p, dx: w.dx, dy: w.dy }); wheel.current = { dx: 0, dy: 0, t: null }; }, 60);
  };
  const onKey = async (e) => {
    const ctrl = e.ctrlKey || e.metaKey, k = e.key;
    if (ctrl && k.toLowerCase() === 'v') {
      e.preventDefault();
      try { const t = await navigator.clipboard.readText(); if (t) send({ type: 'text', text: t }); } catch {}
      return;
    }
    if (!ctrl && !e.altKey && k.length === 1) { e.preventDefault(); send({ type: 'text', text: k }); return; }
    if (NAV_KEYS.includes(k) || (ctrl && ['a', 'c', 'x', 'z'].includes(k.toLowerCase()))) {
      e.preventDefault();
      send({ type: 'key', key: ctrl && k.length === 1 ? k.toLowerCase() : k, ctrl, shift: e.shiftKey, alt: e.altKey });
    }
  };
  // "Are you human?" pages (Cloudflare and the like) usually refuse clicks sent through this view: they loop
  const humanCheck = !!cur && (/just a moment|attention required|un instant|einen moment|un momento|verify you are human|checking your browser|v[ée]rification|captcha/i.test(cur.title || '')
    || /challenges\.cloudflare\.com|\/cdn-cgi\/challenge|captcha/i.test(cur.url || ''));
  const empty = status?.restoring ? 'The window was closed: the browser is going back to the background, with the same pages…' : problem || (alive ? 'Connecting…' : status?.starting ? 'The agent is opening its browser…' : running ? 'The agent has not opened its browser yet. It opens it when it needs the web.' : 'Browser closed.');
  return (
    <div className="live">
      <div className="live-bar">
        <button className="ghost" disabled={!alive} onClick={() => send({ type: 'back' })} title="Back">←</button>
        <button className="ghost" disabled={!alive} onClick={() => send({ type: 'forward' })} title="Forward">→</button>
        <button className="ghost" disabled={!alive} onClick={() => send({ type: 'reload' })} title="Reload">⟳</button>
        <input className="url" disabled={!alive} value={urlText} placeholder="Address or search" onFocus={() => setEditing(true)} onBlur={() => setEditing(false)}
          onChange={(e) => setUrlText(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') { send({ type: 'navigate', url: urlText }); e.currentTarget.blur(); } }} />
      </div>
      {tabs.length > 1 && (
        <div className="live-tabs">{tabs.map((t) => <button key={t.id} className={t.id === target ? 'on' : ''} onClick={() => setTarget(t.id)} title={t.url}>{t.title || t.url}</button>)}</div>
      )}
      {humanCheck && (
        <div className="live-check">
          {status?.headless !== false ? <>
            <span>This site is checking that you are human. These checks usually refuse clicks sent through this view, so they loop. Complete it in a normal window:</span>
            <button className="primary small" onClick={() => onWindow?.(target)}>Open in a window</button>
          </> : <span>This site is checking that you are human: complete the check in the browser window on your desktop.</span>}
        </div>
      )}
      <div className="live-screen" ref={boxRef} tabIndex={0} onKeyDown={onKey}>
        {alive && frame
          ? <img ref={imgRef} src={`data:image/jpeg;base64,${frame.img}`} onMouseDown={onDown} onWheel={onWheel} draggable={false} alt="Agent browser" />
          : <div className="live-empty">{empty}</div>}
      </div>
      {problem && alive && frame && <div className="hint warn">{problem}</div>}
    </div>
  );
}

function BrowserPanel({ open, setOpen, width, setWidth, nodes, run, focusId, setFocusId, companyId, assistantWeb }) {
  const agents = useMemo(() => [
    ...(assistantWeb ? [{ id: ASSISTANT_BOX, type: 'agent', data: { name: 'Assistant' } }] : []), // the chat assistant's own browser
    ...nodes.filter((n) => n.type === 'agent' && browserMode(n.data) !== 'off'),
  ], [nodes, assistantWeb]);
  const bk = (a) => browserKey(companyId, a.id); // each company's agents have their own browser profiles
  const ids = agents.map(bk).join(',');
  const [status, setStatus] = useState({});
  const [msg, setMsg] = useState('');
  useEffect(() => {
    if (!ids) { setStatus({}); return undefined; }
    let stop = false;
    const tick = () => fetch(`/api/browsers?ids=${encodeURIComponent(ids)}`).then((r) => r.json()).then((j) => { if (!stop) setStatus(j); }).catch(() => {});
    tick();
    const iv = setInterval(tick, open ? 1500 : 4000);
    return () => { stop = true; clearInterval(iv); };
  }, [ids, open]);
  const stOf = (a) => status[bk(a)] || {};
  const liveCount = agents.filter((a) => stOf(a).alive).length;
  if (!open) return <button className="browser-tab" onClick={() => setOpen(true)} title="Show the agents' browsers">🌐 Browsers{liveCount ? ` · ${liveCount} open` : ''}</button>;
  const sel = agents.find((a) => a.id === focusId) || agents.find((a) => stOf(a).active) || agents.find((a) => stOf(a).alive) || agents[0] || null;
  const st = (sel && stOf(sel)) || {};
  const act = async (url, body) => {
    setMsg('');
    const j = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.json()).catch((e) => ({ error: e.message }));
    if (j.error) setMsg(j.error);
  };
  const startResize = (ev) => {
    ev.preventDefault();
    const x0 = ev.clientX, w0 = width;
    const move = (e) => setWidth(Math.max(380, Math.min(window.innerWidth * 0.8, w0 + (x0 - e.clientX))));
    const up = () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); };
    window.addEventListener('pointermove', move); window.addEventListener('pointerup', up);
  };
  const stateOf = (a) => (stOf(a).active ? 'agent working' : stOf(a).alive ? 'open' : 'closed');
  return (
    <aside className="browser-panel" style={{ width }}>
      <div className="bp-resize" onPointerDown={startResize} title="Drag to resize" />
      <div className="bp-head">
        <b>🌐 Agents' browsers</b>
        {agents.length > 0 && (
          <select value={sel?.id || ''} onChange={(e) => setFocusId(e.target.value)}>
            {agents.map((a) => <option key={a.id} value={a.id}>{nodeLabel(a)} · {stateOf(a)}</option>)}
          </select>
        )}
        <div className="spacer" />
        <button className="ghost" onClick={() => setOpen(false)} title="Hide the panel">⟩ Hide</button>
      </div>
      {!sel ? <p className="hint pad">No agent uses a browser. On an agent box, set Browser to "Own browser".</p>
        : (
          <>
            <div className="bp-actions">
              {st.alive ? (
                <>
                  {st.headless !== false && <button className="primary" onClick={() => act('/api/browsers/window', { id: bk(sel), label: nodeLabel(sel) })} disabled={st.active} title="Reopen it as a normal window on your desktop, with the same pages: for logins and 'are you human' checks that refuse this view">Open in a window (for logins)</button>}
                  {st.headless === false && <button onClick={() => act('/api/browsers/background', { id: bk(sel), label: nodeLabel(sel) })} disabled={st.active} title="Close the window and keep the browser running in the background, with the same pages">Done: back to background</button>}
                  <button onClick={() => act('/api/browsers/stop', { id: bk(sel) })} disabled={st.active}>Close browser</button>
                </>
              ) : <button className="primary" onClick={() => act('/api/browsers/start', { id: bk(sel), label: nodeLabel(sel) })} disabled={st.active}>Open browser (to log in)</button>}
              <span className="muted">{st.active ? `${nodeLabel(sel)} is using it now` : st.alive ? (st.headless === false ? 'Open as a window on your desktop' : 'Click the view, then type') : ''}</span>
            </div>
            {st.alive && st.headless === false && (
              <p className="hint pad">The window on your desktop is {nodeLabel(sel)}'s browser. When you're done, click <b>Done: back to background</b> or simply close the window: either way the browser carries on in the background, with the same pages and logins.</p>
            )}
            {st.restored && st.alive && st.headless !== false && (
              <p className="hint pad">You closed the window: {nodeLabel(sel)}'s browser is back in the background, with the same pages.</p>
            )}
            {msg && <p className="hint warn pad">{msg}</p>}
            <LiveView key={bk(sel)} id={bk(sel)} status={st} running={run[sel.id]?.status === 'working'}
              onWindow={(target) => act('/api/browsers/window', { id: bk(sel), label: nodeLabel(sel), target })} />
            <p className="hint pad">Each agent has its own browser profile: log in here once and it stays logged in. Its browser stays open between its turns, and closes after 30 minutes without use. Passwords go straight to the site; the app only keeps the profile, in its data folder.</p>
          </>
        )}
    </aside>
  );
}

// ---------- companies (left side, like a list of conversations) ----------
const DEFAULT_NAME = 'Untitled company';
const ago = (t) => {
  const s = (Date.now() - new Date(t).getTime()) / 1000;
  return s < 60 ? 'now' : s < 3600 ? `${Math.floor(s / 60)} min` : s < 86400 ? `${Math.floor(s / 3600)} h` : `${Math.floor(s / 86400)} d`;
};
function groupOf(t) {
  const d = new Date(t), now = new Date();
  const day = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diff = (day(now) - day(d)) / 86400000;
  return diff <= 0 ? 'Today' : diff <= 1 ? 'Yesterday' : diff <= 7 ? 'Previous 7 days' : diff <= 30 ? 'Previous 30 days' : 'Older';
}
// a name from the company's goal, for companies still called "Untitled company"
function nameFromCanvas(nodes) {
  const g = nodes.find((n) => n.type === 'goal' && (n.data?.text?.trim() || n.data?.title?.trim()));
  if (!g) return '';
  const title = g.data.title?.trim();
  if (title && !/^(mission|goal|brief|objective)$/i.test(title)) return title.slice(0, 60);
  const words = (g.data.text || '').replace(/\s+/g, ' ').trim().split(' ');
  return words.length ? words.slice(0, 7).join(' ').replace(/[.,;:]+$/, '') + (words.length > 7 ? '…' : '') : '';
}
function CompanyList({ list, currentId, unreadOf, onSelect, onNew, onRename, onDelete }) {
  const [editing, setEditing] = useState(null);
  const [text, setText] = useState('');
  const [q, setQ] = useState('');
  const shown = list.filter((c) => !q || c.name.toLowerCase().includes(q.toLowerCase()));
  const groups = [];
  for (const c of shown) {
    const g = groupOf(c.lastActivity || c.updatedAt);
    if (!groups.length || groups[groups.length - 1].g !== g) groups.push({ g, items: [] });
    groups[groups.length - 1].items.push(c);
  }
  const commit = (c) => { const t = text.trim(); setEditing(null); if (t && t !== c.name) onRename(c.id, t); };
  return (
    <div className="history">
      <div className="hist-head">
        <div className="pal-title">Companies</div>
        <button className="ghost hist-new" onClick={onNew} title="New company">＋ New</button>
      </div>
      {list.length > 6 && <input className="hist-search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search companies" />}
      <div className="hist-list">
        {groups.map(({ g, items }) => (
          <div key={g}>
            <div className="hist-group">{g}</div>
            {items.map((c) => {
              const state = c.working ? 'working' : c.status === 'running' ? 'running' : c.status === 'stopping' ? 'stopping' : 'idle';
              const unread = unreadOf(c);
              return (
                <div key={c.id} className={`hist-item ${c.id === currentId ? 'on' : ''}`} onClick={() => c.id !== currentId && onSelect(c.id)}
                  onDoubleClick={() => { setEditing(c.id); setText(c.name); }}
                  title={`${c.name}\n${state === 'working' ? `${c.working} agent${c.working > 1 ? 's' : ''} working` : state === 'running' ? 'Running, all waiting' : state === 'stopping' ? 'Stopping' : 'Stopped'}\nDouble-click to rename`}>
                  <span className={`hist-dot ${state}`} />
                  {editing === c.id
                    ? <input autoFocus className="hist-edit" value={text} onChange={(e) => setText(e.target.value)} onClick={(e) => e.stopPropagation()}
                        onBlur={() => commit(c)} onKeyDown={(e) => { if (e.key === 'Enter') commit(c); if (e.key === 'Escape') setEditing(null); }} />
                    : <span className="hist-name">{c.name}</span>}
                  {unread > 0 && <span className="badge">{unread}</span>}
                  <span className="hist-time">{ago(c.lastActivity || c.updatedAt)}</span>
                  <button className="ghost hist-del" title="Delete this company" onClick={(e) => { e.stopPropagation(); onDelete(c); }}>✕</button>
                </div>
              );
            })}
          </div>
        ))}
        {!shown.length && <p className="hint pad">{q ? 'No company matches.' : 'No company yet.'}</p>}
      </div>
    </div>
  );
}

// ---------- app ----------
function Flow() {
  const initial = useMemo(loadInitial, []);
  const [nodes, setNodes, onNodesChange] = useNodesState([]);
  const [edges, setEdges, onEdgesChange] = useEdgesState([]);
  const [companyId, setCompanyId] = useState(null);
  const [list, setList] = useState([]);
  const [run, setRun] = useState({}); // live state of each box, streamed from the server
  const [companyState, setCompanyState] = useState({ status: 'idle' });
  const [messages, setMessages] = useState([]);
  const [messagesOf, setMessagesOf] = useState(null); // which company the messages shown belong to
  const [flash, setFlash] = useState({});
  const [settings, setSettings] = useState(() => ({ ...initial.settings, dockTab: 'assistant', chatOpen: true })); // at startup: the assistant's chat is open
  const [intro, setIntro] = useState(true); // at startup: a line on the canvas points to the assistant's chat
  const [files, setFiles] = useState([]);
  const [filesFolder, setFilesFolder] = useState('');
  const refreshFiles = useCallback(() => fetch('/api/files').then((r) => r.json()).then((j) => { setFiles(j.files || []); setFilesFolder(j.folder || ''); }).catch(() => {}), []);
  const nodesRef = useRef([]), edgesRef = useRef([]), undoRef = useRef({}), framesRef = useRef({});
  const companyRef = useRef(null), savedKey = useRef(''), pendingSave = useRef(null);
  const [health, setHealth] = useState({});
  const [timeoutHours, setTimeoutHours] = useState(24);
  const [quotas, setQuotas] = useState(null);
  const [catalog, setCatalog] = useState({});
  const [modelsBusy, setModelsBusy] = useState(false);
  const loadModels = useCallback((refresh) => {
    if (refresh) setModelsBusy(true);
    return fetch('/api/models' + (refresh ? '?refresh=1' : '')).then((r) => r.json()).then(setCatalog).catch(() => {}).finally(() => setModelsBusy(false));
  }, []);
  const running = companyState.status !== 'idle';
  const [banner, setBanner] = useState(null);
  const [selectedId, setSelectedId] = useState(null);
  const [browserFocus, setBrowserFocus] = useState(null);
  const [wsTick, setWsTick] = useState(0);
  const fileRef = useRef(null);
  const rf = useReactFlow();

  // UI settings stay in this browser; companies (canvas, agents, messages) are kept by the server
  const [migrated, setMigrated] = useState(!initial.legacy);
  useEffect(() => {
    if (!migrated) return undefined;
    const t = setTimeout(() => { try { localStorage.setItem(STORE, JSON.stringify({ settings })); } catch {} }, 300);
    return () => clearTimeout(t);
  }, [settings, migrated]);

  const refreshList = useCallback(() => api.list().then((l) => { if (Array.isArray(l)) setList(l); return l; }), []);
  const current = list.find((c) => c.id === companyId) || null;

  // the canvas is saved to the server shortly after each change
  const flushSave = useCallback(() => {
    const p = pendingSave.current;
    if (!p) return Promise.resolve();
    clearTimeout(p.timer); pendingSave.current = null;
    return api.save(p.id, p.patch).then(() => refreshList());
  }, [refreshList]);
  useEffect(() => {
    if (!companyId || companyRef.current !== companyId) return;
    const graph = graphOf(nodes, edges);
    const key = JSON.stringify(graph);
    if (key === savedKey.current) return;
    savedKey.current = key;
    const patch = { ...graph };
    const c = list.find((x) => x.id === companyId);
    if (c?.name === DEFAULT_NAME) { const n = nameFromCanvas(nodes); if (n) patch.name = n; }
    if (pendingSave.current) clearTimeout(pendingSave.current.timer);
    pendingSave.current = { id: companyId, patch, timer: setTimeout(flushSave, 500) };
  }, [nodes, edges, companyId]);

  const openCompany = useCallback(async (id) => {
    await flushSave();
    const c = await api.get(id);
    if (c.error) { setBanner(c.error); return; }
    savedKey.current = JSON.stringify(graphOf(c.nodes || [], c.edges || []));
    companyRef.current = id;
    undoRef.current = {};
    setSelectedId(null);
    setNodes(c.nodes || []); setEdges(c.edges || []);
    setCompanyId(id);
    setSettings((x) => ({ ...x, currentCompany: id }));
    setTimeout(() => rf.fitView({ padding: 0.2 }), 80);
  }, [flushSave]);

  // first load: pick the last company opened (and, once, turn the old in-browser canvas into a company)
  useEffect(() => {
    (async () => {
      let l = await refreshList();
      if (!Array.isArray(l)) { setBanner('Server not reachable. Start it with: node server.js'); return; }
      if (initial.legacy) {
        const main = l.find((c) => c.id === 'main');
        if (main) await api.save('main', { ...initial.legacy, fromLegacy: false, quiet: true });
        else if (!l.length) await api.create('My company', initial.legacy.nodes, initial.legacy.edges);
        try { // the assistant conversation goes with it
          const chat = localStorage.getItem(CHAT_STORE);
          l = await refreshList();
          if (chat && l[0]) localStorage.setItem(`${CHAT_STORE}:${(l.find((c) => c.id === 'main') || l[0]).id}`, chat);
          localStorage.removeItem(CHAT_STORE);
        } catch {}
        setMigrated(true);
      }
      if (!l.length) {
        const t = TEMPLATES.tshirt.build(); // the first company: a simple online T-shirt shop
        await api.create(TEMPLATES.tshirt.label, t.nodes, t.edges);
        l = await refreshList();
      }
      const pick = l.find((c) => c.id === initial.settings.currentCompany) || l[0];
      if (pick) openCompany(pick.id);
    })();
    const iv = setInterval(refreshList, 3000);
    return () => clearInterval(iv);
  }, []);

  const newCompany = async (name = DEFAULT_NAME, n = [], e = [], { carryChat = false } = {}) => {
    await flushSave();
    const j = await api.create(name, n, e);
    if (j.error) { setBanner(j.error); return; }
    if (carryChat) { // the assistant exchange that made this company follows it
      await new Promise((r) => setTimeout(r, 300));
      try { const old = JSON.parse(localStorage.getItem(`${CHAT_STORE}:${companyRef.current}`)) || []; localStorage.setItem(`${CHAT_STORE}:${j.id}`, JSON.stringify(old.slice(-2))); } catch {}
    }
    await refreshList();
    await openCompany(j.id);
  };
  const renameCompany = async (id, name) => { await api.save(id, { name, quiet: true }); refreshList(); };
  const deleteCompany = async (c) => {
    if (!window.confirm(`Delete "${c.name}"?\n\nIts agents, messages, memory and browser logins are deleted. This can't be undone.`)) return;
    if (pendingSave.current?.id === c.id) { clearTimeout(pendingSave.current.timer); pendingSave.current = null; }
    const j = await api.remove(c.id);
    if (j.error) { setBanner(j.error); return; }
    const l = await refreshList();
    if (c.id === companyId) {
      companyRef.current = null;
      if (l.length) openCompany(l[0].id); else newCompany();
    }
  };

  const refreshQuotas = useCallback(() => fetch('/api/quotas').then((r) => r.json()).then(setQuotas).catch(() => {}), []);
  useEffect(() => {
    fetch('/api/health').then((r) => r.json()).then((j) => { setHealth(j.providers || {}); if (j.timeoutSec > 0) setTimeoutHours(Math.round(j.timeoutSec / 36) / 100); })
      .catch(() => setBanner('Server not reachable. Start it with: node server.js'));
    refreshQuotas();
    refreshFiles();
    loadModels(false);
    setTimeout(() => loadModels(false), 20000); // the server lists models from the CLIs in the background at first start
    const t = setInterval(refreshQuotas, 30000);
    return () => clearInterval(t);
  }, [refreshQuotas]);

  // live company state from the server (it keeps running when this page is closed)
  useEffect(() => {
    if (!companyId) return undefined;
    setRun({}); setMessages([]); setMessagesOf(null); setCompanyState({ status: 'idle' }); setFlash({});
    const es = new EventSource(`/api/companies/${companyId}/events`);
    let qt = null, wt = null;
    const bump = () => { clearTimeout(qt); qt = setTimeout(refreshQuotas, 1500); };
    const bumpWs = () => { clearTimeout(wt); wt = setTimeout(() => setWsTick((x) => x + 1), 600); };
    es.onmessage = (ev) => {
      let m; try { m = JSON.parse(ev.data); } catch { return; }
      if (m.type === 'snapshot') { setRun(m.boxes || {}); setMessages(m.messages || []); setMessagesOf(companyId); setCompanyState(m.company || { status: 'idle' }); bumpWs(); }
      else if (m.type === 'box') {
        setRun((r) => ({ ...r, [m.id]: { ...r[m.id], ...m.patch } }));
        if (m.patch.status && m.patch.status !== 'working') { bump(); bumpWs(); }
        else if (m.patch.activity?.step && /^writing\b|^running\b/i.test(m.patch.activity.step)) bumpWs();
      }
      else if (m.type === 'company') { setCompanyState(m.patch); if (m.patch.status === 'idle') bump(); bumpWs(); }
      else if (m.type === 'message') {
        const msg = m.message;
        setMessages((ms) => [...ms.slice(-499), msg]);
        if (msg.from.id !== 'founder' && msg.to.id !== 'founder') {
          const key = `${msg.from.id}|${msg.to.id}`;
          setFlash((f) => ({ ...f, [key]: { from: msg.from.id, label: msg.from.name, at: Date.now() } }));
          setTimeout(() => setFlash((f) => { if (!f[key] || Date.now() - f[key].at < 2400) return f; const { [key]: _, ...rest } = f; return rest; }), 2600);
        }
      }
    };
    return () => { es.close(); clearTimeout(qt); clearTimeout(wt); };
  }, [refreshQuotas, companyId]);

  // actions carry the canvas as you see it: the server saves it first, so the company always matches the screen
  const graphNow = () => graphOf(nodesRef.current, edgesRef.current);
  const act = async (fn) => {
    if (!companyId) return { error: 'No company open' };
    await flushSave();
    const j = await fn(companyId, graphNow());
    if (j.error) setBanner(j.error);
    refreshList();
    return j;
  };
  const start = () => { if (!running) { setBanner(null); act((id, g) => api.start(id, g)); } };
  const stop = () => act((id) => api.stop(id));
  const sendFounder = (to, text) => act((id, g) => api.message(id, to, text, g));
  const wake = (boxId) => act((id, g) => api.wake(id, boxId, g));
  const forget = (boxId) => act((id) => api.forget(id, boxId));
  const restart = (boxId) => act((id, g) => api.restart(id, boxId, g));
  const resetOutputs = () => act((id) => api.reset(id));

  const onConnect = useCallback((c) => setEdges((es) => (es.some((e) => (e.source === c.source && e.target === c.target) || (e.source === c.target && e.target === c.source))
    ? es : addEdge({ ...c, id: `e-${c.source}-${c.target}-${Date.now().toString(36)}` }, es))), [setEdges]);
  const isValidConnection = useCallback((c) => c.source !== c.target, []);
  const onSel = useCallback(({ nodes: sel }) => setSelectedId(sel.length === 1 ? sel[0].id : null), []);

  const addNode = (type, provider) => {
    const c = rf.screenToFlowPosition({ x: window.innerWidth / 2, y: window.innerHeight / 2 });
    const id = `${type}-${Math.random().toString(36).slice(2, 8)}`;
    const data = type === 'goal' ? { title: 'Goal', text: '' }
      : type === 'agent' ? { name: 'Agent', role: '', provider, model: '', instructions: '' }
      : type === 'council' ? { name: 'Council', question: '', members: ['claude', 'codex', 'gemini'], rounds: 2, chairman: 'claude' }
      : type === 'file' ? { name: '', file: '' }
      : { name: 'Output' };
    if (type === 'file') refreshFiles();
    setNodes((ns) => {
      // people have no box behind them: put the new one in a free spot near the centre so it never lands on someone
      const free = (x, y) => !ns.some((n) => {
        const w = n.measured?.width || 220, h = n.measured?.height || 140;
        return x < n.position.x + w + 24 && x + 230 > n.position.x - 24 && y < n.position.y + h + 24 && y + 150 > n.position.y - 24;
      });
      let pos = { x: c.x - 110, y: c.y - 60 };
      for (let i = 0; i < 80 && !free(pos.x, pos.y); i++) pos = { x: c.x - 110 + Math.cos(i * 0.9) * (80 + i * 16), y: c.y - 60 + Math.sin(i * 0.9) * (80 + i * 16) };
      return [...ns.map((n) => ({ ...n, selected: false })), { id, type, data, selected: true, position: { x: Math.round(pos.x), y: Math.round(pos.y) } }];
    });
    setSelectedId(id);
  };
  const updateEdge = useCallback((id, patch) => setEdges((es) => es.map((e) => (e.id === id ? { ...e, data: { ...(e.data || {}), ...patch } } : e))), [setEdges]);
  const update = (id, patch) => setNodes((ns) => ns.map((n) => (n.id === id ? { ...n, data: { ...n.data, ...patch } } : n)));
  const del = (id) => { setNodes((ns) => ns.filter((n) => n.id !== id)); setEdges((es) => es.filter((e) => e.source !== id && e.target !== id)); setSelectedId(null); };

  const loadTemplate = async (key) => {
    if (!key) return;
    const t = TEMPLATES[key].build(), label = TEMPLATES[key].label.replace(/\s*\(.*\)\s*$/, '');
    if (nodes.length) { // a template on a company that has boxes: it becomes a new company
      if (!window.confirm(`Create a new company from the template "${label}"?`)) return;
      return newCompany(label, t.nodes, t.edges);
    }
    setNodes(t.nodes); setEdges(t.edges); setSelectedId(null);
    if (current?.name === DEFAULT_NAME) renameCompany(companyId, label);
    resetOutputs();
    setTimeout(() => rf.fitView({ padding: 0.2 }), 60);
  };
  const exportJson = () => {
    const blob = new Blob([JSON.stringify({ name: current?.name || 'company', nodes: nodes.map(strip), edges: edges.map(stripE) }, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob); a.download = `${(current?.name || 'company').replace(/[^\w .-]+/g, '').trim() || 'company'}.json`; a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  };
  const importJson = async (e) => { // an imported file becomes a new company
    const f = e.target.files?.[0];
    e.target.value = '';
    if (!f) return;
    try {
      const j = JSON.parse(await f.text());
      await newCompany(String(j.name || f.name.replace(/\.json$/i, '')).slice(0, 80), j.nodes || [], j.edges || []);
    } catch (err) { setBanner('Invalid file: ' + err.message); }
  };

  nodesRef.current = nodes; edgesRef.current = edges;
  const applyFromAssistant = (actions) => {
    if (actions[0]?.op === 'new_company') { // the assistant builds a new company: the current one is kept
      const res = applyActions([], [], actions.slice(1));
      const name = String(actions[0].name || nameFromCanvas(res.nodes) || DEFAULT_NAME).slice(0, 80);
      newCompany(name, res.nodes, res.edges, { carryChat: true });
      return { ...res, text: `New company "${name}": ${res.text || 'empty'}`, changed: true };
    }
    const before = { nodes: nodesRef.current, edges: edgesRef.current };
    const res = applyActions(before.nodes, before.edges, actions);
    if (!res.changed) return res;
    const key = `u${Date.now()}${Math.random().toString(36).slice(2, 5)}`;
    undoRef.current[key] = before;
    setNodes(res.nodes); setEdges(res.edges);
    if (res.added) setTimeout(() => rf.fitView({ padding: 0.15, duration: 400 }), 120);
    return { ...res, key };
  };
  const undoAssistant = (key) => {
    const b = undoRef.current[key];
    if (!b) return false;
    setNodes(b.nodes); setEdges(b.edges); delete undoRef.current[key];
    return true;
  };
  const setChat = (chat) => setSettings((s) => ({ ...s, chat: { ...s.chat, ...chat } }));

  // department frames, derived from the boxes' "department" field
  const frames = useMemo(() => {
    const g = {};
    nodes.forEach((n) => {
      const d = n.data?.department?.trim();
      if (!d) return;
      const w = n.measured?.width || 220, h = n.measured?.height || 120;
      const b = (g[d] ||= { x1: Infinity, y1: Infinity, x2: -Infinity, y2: -Infinity, count: 0 });
      b.x1 = Math.min(b.x1, n.position.x); b.y1 = Math.min(b.y1, n.position.y);
      b.x2 = Math.max(b.x2, n.position.x + w); b.y2 = Math.max(b.y2, n.position.y + h); b.count++;
    });
    return Object.entries(g).map(([name, b]) => ({
      id: `dept:${name}`, type: 'dept', position: { x: b.x1 - 22, y: b.y1 - 42 }, zIndex: -1,
      data: { label: name, count: b.count, w: b.x2 - b.x1 + 44, h: b.y2 - b.y1 + 64 },
      selectable: false, draggable: true, connectable: false, deletable: false, focusable: false,
    }));
  }, [nodes]);
  framesRef.current = Object.fromEntries(frames.map((f) => [f.id, f.position]));
  const nodesView = useMemo(() => [...frames, ...nodes], [frames, nodes]);
  const departments = useMemo(() => [...new Set(nodes.map((n) => n.data?.department?.trim()).filter(Boolean))], [nodes]);
  const onNodesChangeAll = useCallback((changes) => {
    const real = [], moves = [];
    for (const c of changes) {
      if (String(c.id || '').startsWith('dept:')) { if (c.type === 'position' && c.position) moves.push(c); }
      else real.push(c);
    }
    if (real.length) onNodesChange(real);
    if (moves.length) {
      setNodes((ns) => {
        let out = ns;
        for (const m of moves) {
          const prev = framesRef.current[m.id];
          if (!prev) continue;
          const dx = m.position.x - prev.x, dy = m.position.y - prev.y, name = m.id.slice(5);
          framesRef.current[m.id] = m.position;
          out = out.map((n) => (n.data?.department?.trim() === name ? { ...n, position: { x: n.position.x + dx, y: n.position.y + dy } } : n));
        }
        return out;
      });
    }
  }, [onNodesChange, setNodes]);

  const edgesView = useMemo(() => edges.map((e) => {
    const f = flash[`${e.source}|${e.target}`] || flash[`${e.target}|${e.source}`];
    const working = run[e.source]?.status === 'working' || run[e.target]?.status === 'working';
    return {
      ...e, type: 'flow', markerEnd: ARROW, markerStart: ARROW, animated: !!f,
      data: { ...(e.data || {}), msg: f ? f.label : null },
      className: [f ? (f.from === e.source ? 'e-msg' : 'e-msg e-rev') : '', working ? 'e-run' : ''].join(' '),
    };
  }), [edges, run, flash]);
  const selected = nodes.find((n) => n.id === selectedId) || null;
  const nWorking = Object.values(run).filter((s) => s?.status === 'working').length;
  const selectBox = (id) => {
    setNodes((ns) => ns.map((n) => (n.selected === (n.id === id) ? n : { ...n, selected: n.id === id })));
    setSelectedId(id);
    const n = nodesRef.current.find((x) => x.id === id);
    if (n) rf.setCenter(n.position.x + 125, n.position.y + 70, { zoom: rf.getZoom(), duration: 300 });
  };
  const ended = companyState.finishedAt && !running ? `Stopped ${hhmm(companyState.finishedAt)}` : '';
  // messages from the agents to the founder that haven't been seen, per company
  const seen = settings.seen || {};
  const dockShowsInbox = settings.chatOpen !== false && (settings.dockTab || 'messages') === 'messages';
  const lastFounderId = messagesOf === companyId ? messages.reduce((m, x) => (x.to.id === 'founder' && x.id > m ? x.id : m), 0) : 0;
  const unread = dockShowsInbox ? 0 : messages.filter((m) => m.to.id === 'founder' && m.id > (seen[companyId] || 0)).length;
  const unreadOf = (c) => (c.id === companyId ? unread : (c.founder || []).filter((i) => i > (seen[c.id] || 0)).length);
  const totalUnread = list.reduce((n, c) => n + unreadOf(c), 0);
  useEffect(() => {
    if (companyId && dockShowsInbox && lastFounderId > (seen[companyId] || 0)) setSettings((x) => ({ ...x, seen: { ...(x.seen || {}), [companyId]: lastFounderId } }));
  }, [dockShowsInbox, lastFounderId, companyId, messagesOf]);
  useEffect(() => { document.title = `${totalUnread ? `(${totalUnread}) ` : ''}${current?.name ? `${current.name} · ` : ''}My agent company`; }, [totalUnread, current?.name]);

  return (
    <RunCtx.Provider value={{ run, health, timeoutHours, catalog, modelsBusy, refreshModels: () => loadModels(true), updateEdge, files, filesFolder, refreshFiles, departments }}>
      <div className="app">
        <header className="top">
          <div className="brand" title={current?.name || ''}><span className="logo">◆</span><span className="brand-name">{current?.name || 'My agent company'}</span></div>
          <button onClick={resetOutputs} disabled={running} title="Clear the boxes' work and the messages (agents keep their memory)"><span className="wide">Clear outputs</span><span className="narrow">Clear</span></button>
          <button onClick={() => setSettings((x) => ({ ...x, browserOpen: !x.browserOpen }))} title="The agents' browsers">🌐<span className="wide"> Browsers</span></button>
          <div className="spacer" />
          <div className="quotas">{['claude', 'codex', 'gemini'].map((id) => <QuotaChip key={id} id={id} q={quotas?.[id]} h={health[id]} />)}</div>
        </header>
        {banner && <div className="banner" onClick={() => setBanner(null)}>{banner}<span className="muted"> (click to dismiss)</span></div>}
        <div className="main">
          <nav className="palette">
            <div className="pal-run">
              <button className="primary block" onClick={() => start()} disabled={running} title="The agents linked to a goal start; the others wake up when they get a message">
                {companyState.status === 'stopping' ? 'Stopping…' : running ? `Running · ${nWorking ? `${nWorking} working` : 'all waiting'}` : '▶ Start company'}</button>
              {running && <button className="block" onClick={stop} disabled={companyState.status !== 'running'}>■ Stop</button>}
              {ended && <div className="muted co-status">{ended}</div>}
            </div>
            <div className="pal-title">Add a box</div>
            <button onClick={() => addNode('goal')}><i style={{ background: TYPE_COLOR.goal }} />Goal</button>
            <button onClick={() => addNode('agent', 'claude')} title="An agent on Claude: change its provider (GPT, Gemini…) in its panel"><i className="round" style={{ background: `linear-gradient(135deg, ${PROVIDERS.claude.color} 33%, ${PROVIDERS.codex.color} 33% 66%, ${PROVIDERS.gemini.color} 66%)` }} />Agent</button>
            <button onClick={() => addNode('council')}><i className="round" style={{ background: TYPE_COLOR.council }} />Council</button>
            <button onClick={() => addNode('result')}><i style={{ background: TYPE_COLOR.result }} />Output</button>
            <button onClick={() => addNode('file')}><i style={{ background: TYPE_COLOR.file }} />File</button>
            <CompanyList list={list} currentId={companyId} unreadOf={unreadOf} onSelect={openCompany} onNew={() => newCompany()}
              onRename={renameCompany} onDelete={deleteCompany} />
          </nav>
          <div className="center">
          <div className="canvas">
            {intro && settings.dockTab === 'assistant' && settings.chatOpen !== false && (
              <div className="intro" onClick={() => setIntro(false)} title="Click to hide">
                <div className="intro-title">Describe what company you want to build</div>
                <div className="intro-sub">Type it in the assistant's chat below, for example: "a small team that finds and sells vintage cameras online".</div>
                <div className="intro-arrow">↓</div>
              </div>
            )}
            <ReactFlow
              nodes={nodesView} edges={edgesView} nodeTypes={nodeTypes} edgeTypes={edgeTypes}
              onNodesChange={onNodesChangeAll} onEdgesChange={onEdgesChange} onConnect={onConnect}
              isValidConnection={isValidConnection} onSelectionChange={onSel}
              colorMode="dark" fitView fitViewOptions={{ padding: 0.2 }} connectionMode={ConnectionMode.Loose} minZoom={0.05} maxZoom={2.5}
              deleteKeyCode={['Backspace', 'Delete']}
            >
              <Background gap={22} size={1.2} color="#2a2f3a" />
              <Controls />
            </ReactFlow>
          </div>
          <AssistantDock key={companyId || 'none'} companyId={companyId} onSent={() => setIntro(false)}
            open={settings.chatOpen !== false} setOpen={(v) => setSettings((s) => ({ ...s, chatOpen: v }))}
            height={settings.chatHeight || 260} setHeight={(h) => setSettings((s) => ({ ...s, chatHeight: h }))}
            chat={settings.chat || { provider: 'claude', model: '', effort: '' }} setChat={setChat}
            nodes={nodes} edges={edges} run={run} running={running}
            onApply={applyFromAssistant} onUndo={undoAssistant} canUndo={(k) => !!undoRef.current[k]} onRun={() => start()}
            tab={settings.dockTab || 'messages'} setTab={(t) => setSettings((x) => ({ ...x, dockTab: t }))}
            messages={messages} onFounderMessage={sendFounder} onSelect={selectBox} companyStatus={companyState.status}
            showAll={!!settings.showAllMessages} setShowAll={(v) => setSettings((x) => ({ ...x, showAllMessages: v }))} unread={unread} />
          </div>
          <div className="right-pane">
            <WorkspaceTree key={companyId || 'none'} companyId={companyId} nodes={nodes} refreshKey={wsTick} working={nWorking > 0}
              open={settings.workspaceOpen !== false} setOpen={(v) => setSettings((x) => ({ ...x, workspaceOpen: v }))}
              height={settings.workspaceHeight || 220} setHeight={(h) => setSettings((x) => ({ ...x, workspaceHeight: h }))} />
            <Inspector node={selected} s={run[selectedId]} update={update} onDelete={del} onWake={wake} onMessage={sendFounder} onForget={forget} onRestart={restart}
              onShowBrowser={(id) => { setBrowserFocus(id); setSettings((x) => ({ ...x, browserOpen: true })); }} />
          </div>
          <BrowserPanel open={!!settings.browserOpen} setOpen={(v) => setSettings((x) => ({ ...x, browserOpen: v }))}
            width={settings.browserWidth || 640} setWidth={(w) => setSettings((x) => ({ ...x, browserWidth: w }))}
            nodes={nodes} run={run} focusId={browserFocus} setFocusId={setBrowserFocus} companyId={companyId}
            assistantWeb={(settings.chat?.provider || 'claude') !== 'mock' && settings.chat?.browser !== 'off'} />
        </div>
      </div>
    </RunCtx.Provider>
  );
}

createRoot(document.getElementById('root')).render(<ReactFlowProvider><Flow /></ReactFlowProvider>);
