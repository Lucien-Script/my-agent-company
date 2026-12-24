// Autonomous company runtime.
// Every agent runs its own endless loop of turns and keeps its memory (its CLI conversation, plus a journal).
// Links are two-way channels: linked boxes can message each other. An agent takes a turn when it gets a
// message, when it asked to keep working, or when a follow-up it scheduled is due. The company runs until
// the founder presses Stop, and resumes by itself after a server restart. Quota limits and errors put an
// agent to rest and it retries later: nothing is dropped.

const fs = require('fs');
const path = require('path');

const LABEL = { claude: 'Claude', codex: 'GPT', gemini: 'Gemini', mock: 'Mock' };
const nodeLabel = (n) => n?.data?.name || n?.data?.title || n?.type || 'box';
const cut = (t, n) => { const s = String(t ?? ''); return s.length > n ? s.slice(0, n) + ' […]' : s; };
// every agent has its own browser unless it is turned off ("chrome" from older versions counts as "own")
const browserMode = (d) => (d?.provider === 'mock' || d?.browser === 'off' ? 'off' : 'own');
const isActor = (n) => n.type === 'agent' || n.type === 'council';
const LETTERS = 'ABCD';
// time limit of one turn, set in hours on the agent's box; empty or invalid: timeoutSec of config.json.
// At least 1 minute, at most what a Node timer can hold (about 24 days: beyond, it would fire at once)
const turnTimeoutMs = (d) => { const h = Number(d?.timeoutHours); return h > 0 ? Math.min(Math.max(h * 3600e3, 60e3), 2 ** 31 - 1) : undefined; };
// errors that mean "out of quota for now": the agent rests and retries, however long it takes
const LIMIT_RE = /rate.?limit|usage limit|quota|\b429\b|too many requests|limit (reached|exceeded)|out of (credits|usage)|resets? (at|in)\b|capacity/i;
const RETRY_MS = [30e3, 120e3, 600e3]; // other errors: 3 retries, then the agent shows the error
const TIME_SCALE = Number(process.env.AGENTCO_TIME_SCALE) || 1; // tests only

function parseTurnReply(text) {
  const t = String(text || '').trim();
  const cands = [];
  const fence = t.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) cands.push(fence[1]);
  cands.push(t);
  const a = t.indexOf('{'), b = t.lastIndexOf('}');
  if (a >= 0 && b > a) cands.push(t.slice(a, b + 1));
  for (const c of cands) {
    try {
      const j = JSON.parse(c);
      if (j && typeof j === 'object' && ('messages' in j || 'status' in j || 'summary' in j || 'work' in j)) {
        return {
          summary: String(j.summary || '').slice(0, 300),
          work: j.work == null ? '' : String(j.work),
          messages: (Array.isArray(j.messages) ? j.messages : []).filter((m) => m && m.to && m.text).slice(0, 8),
          status: ['continue', 'wait', 'done'].includes(j.status) ? j.status : 'wait',
          wakeIn: Math.max(0, Math.min(10080, Number(j.wake_in_minutes) || 0)),
        };
      }
    } catch {}
  }
  // not JSON: keep the text as the agent's work, no messages
  return { summary: cut(t.split('\n')[0], 200), work: t, messages: [], status: 'done', unparsed: true };
}

function createRuntime({ runAgent, withSlot, killTree, fileInfo, readText, saveRun, dataDir, companyDir, defaults = {}, closeBrowser = async () => {}, browserKey = (id) => id, companyId = '', workDir = '' }) {
  const SESSIONS = path.join(dataDir, 'sessions.json');
  let sessions = {};
  try { sessions = JSON.parse(fs.readFileSync(SESSIONS, 'utf8')); } catch {}
  const saveSessions = () => fs.writeFile(SESSIONS, JSON.stringify(sessions, null, 1), () => {});
  // each agent's journal (its own summary of past turns) survives restarts too
  const MEMORY = path.join(dataDir, 'memory.json');
  let memory = {};
  try { memory = JSON.parse(fs.readFileSync(MEMORY, 'utf8')); } catch {}
  let memTimer = null;
  const saveMemory = () => { clearTimeout(memTimer); memTimer = setTimeout(() => fs.writeFile(MEMORY, JSON.stringify(memory), () => {}), 500); };

  const co = {
    status: 'idle', quiet: true, startedAt: null, finishedAt: null, reason: '', runId: null, settings: { maxTurns: Number(defaults.maxTurns) || 0 },
    graph: { nodes: [], edges: [] }, byId: {}, nb: {}, boxes: {}, messages: [], seq: 0, children: new Map(),
  };
  const timers = new Map();
  const noResume = {};
  let shuttingDown = false;
  const listeners = new Set();
  const emit = (ev) => { for (const l of listeners) { try { l(ev); } catch {} } };

  // company state (boxes, inboxes, messages, schedules) is saved, so the company resumes after a restart
  const STATE = path.join(dataDir, 'company-state.json');
  const stateJson = (resume) => {
    const boxes = {};
    for (const [id, b] of Object.entries(co.boxes)) {
      const { running, limitHit, ...rest } = b; // a turn in progress keeps its messages (inflight): redone after a crash
      boxes[id] = rest;
    }
    return JSON.stringify({ resume, boxes, messages: co.messages.slice(-500), graph: co.graph, seq: co.seq, startedAt: co.startedAt, finishedAt: co.finishedAt, reason: co.reason, runId: co.runId, settings: co.settings });
  };
  let persistTimer = null;
  const persist = () => { // at most one write every 0.5 s
    if (persistTimer) return;
    persistTimer = setTimeout(() => { persistTimer = null; fs.writeFile(STATE, stateJson(co.status === 'running'), () => {}); }, 500);
  };
  let saved = null;
  try { saved = JSON.parse(fs.readFileSync(STATE, 'utf8')); } catch {}
  if (saved) Object.assign(co, { boxes: saved.boxes || {}, messages: saved.messages || [], seq: saved.seq || 0, startedAt: saved.startedAt || null, finishedAt: saved.finishedAt || null, reason: saved.reason || '', runId: saved.runId || null });

  // ---------- state helpers ----------
  const patchBox = (id, patch) => {
    Object.assign(co.boxes[id] || (co.boxes[id] = {}), patch); // in place: turns hold a reference to this object
    emit({ type: 'box', id, patch });
  };
  const companyInfo = () => ({ status: co.status, quiet: co.quiet, startedAt: co.startedAt, finishedAt: co.finishedAt, reason: co.reason, settings: co.settings });
  const setCompany = (patch) => { Object.assign(co, patch); emit({ type: 'company', patch: companyInfo() }); };
  function loadGraph(nodes, edges) {
    co.graph = { nodes, edges };
    co.byId = Object.fromEntries(nodes.map((n) => [n.id, n]));
    co.nb = Object.fromEntries(nodes.map((n) => [n.id, new Set()]));
    for (const e of edges) {
      if (!co.byId[e.source] || !co.byId[e.target] || e.source === e.target) continue;
      co.nb[e.source].add(e.target);
      co.nb[e.target].add(e.source);
    }
  }
  if (saved?.graph?.nodes) loadGraph(saved.graph.nodes, saved.graph.edges || []);
  const neighbors = (id, type) => [...(co.nb[id] || [])].map((x) => co.byId[x]).filter((n) => n && (!type || n.type === type));
  const mission = () => {
    const goals = co.graph.nodes.filter((n) => n.type === 'goal' && n.data.text?.trim());
    return goals.length ? goals.map((g) => (goals.length > 1 ? `**${nodeLabel(g)}**: ` : '') + g.data.text.trim()).join('\n\n') : '(no mission defined yet)';
  };
  const findContact = (fromId, name) => {
    const k = String(name || '').trim().toLowerCase();
    if (k === 'founder' || k === 'the founder') return 'founder';
    const cands = neighbors(fromId).filter((n) => ['agent', 'council', 'result'].includes(n.type));
    return (cands.find((n) => n.id === name) || cands.find((n) => nodeLabel(n).toLowerCase() === k)
      || cands.find((n) => nodeLabel(n).toLowerCase().startsWith(k)) || null);
  };
  const newBox = (n) => ({ status: n.type === 'goal' || n.type === 'file' ? 'ready' : 'idle', turns: 0, inbox: [], journal: memory[n.id] || [], history: [] });

  // ---------- timers: scheduled follow-ups and rests ----------
  function armTimer(id) {
    clearTimeout(timers.get(id)); timers.delete(id);
    const b = co.boxes[id];
    if (!b || co.status !== 'running') return;
    const next = Math.min(b.wakeAt || Infinity, b.restUntil || Infinity);
    if (next === Infinity) return;
    timers.set(id, setTimeout(() => {
      timers.delete(id);
      const now = Date.now() + 500;
      if (b.restUntil && b.restUntil <= now) b.restUntil = null;
      if (b.wakeAt && b.wakeAt <= now) { b.wakeAt = null; b.wantsTurn = true; b.wakeReason = b.wakeReason || 'scheduled'; }
      armTimer(id);
      pump();
    }, Math.min(Math.max(0, next - Date.now()), 2 ** 31 - 1)));
  }
  const clearTimers = () => { for (const t of timers.values()) clearTimeout(t); timers.clear(); };

  // ---------- messages ----------
  function post({ from, to, text, kind = 'message' }) {
    const m = {
      id: ++co.seq, at: new Date().toISOString(), kind, text: String(text || ''),
      from: from === 'founder' ? { id: 'founder', name: 'Founder' } : { id: from.id, name: nodeLabel(from) },
      to: to === 'founder' ? { id: 'founder', name: 'Founder' } : { id: to.id, name: nodeLabel(to) },
    };
    co.messages.push(m);
    if (co.messages.length > 2000) co.messages.splice(0, co.messages.length - 2000);
    emit({ type: 'message', message: m });
    if (to !== 'founder') {
      if (to.type === 'result') {
        const b = co.boxes[to.id] || (co.boxes[to.id] = newBox(to));
        const parts = { ...(b.parts || {}), [m.from.name]: m.text };
        patchBox(to.id, { status: 'done', parts, output: Object.entries(parts).map(([k, v]) => `## From ${k}\n\n${v}`).join('\n\n'), updatedAt: m.at });
      } else if (isActor(to)) {
        const b = co.boxes[to.id] || (co.boxes[to.id] = newBox(to));
        b.inbox = [...(b.inbox || []), m];
        patchBox(to.id, { pending: b.inbox.length });
      }
    }
    persist();
    return m;
  }

  // ---------- prompts ----------
  function contactsBlock(node) {
    const lines = neighbors(node.id).map((n) => {
      if (n.type === 'agent') return `- ${nodeLabel(n)}: agent${n.data.role ? `, ${n.data.role}` : ''}${n.data.department ? ` (${n.data.department})` : ''}, on ${LABEL[n.data.provider] || n.data.provider}`;
      if (n.type === 'council') return `- ${nodeLabel(n)}: council of ${(n.data.members || []).length} AI models. Send it a question; it debates and sends you back a decision.`;
      if (n.type === 'result') return `- ${nodeLabel(n)}: output. Send your finished deliverable there (each message replaces your previous one).`;
      return null;
    }).filter(Boolean);
    lines.push('- founder: the human founder. Only for decisions only they can take, or things only they can do (for example logging in to a site). Keep it short.');
    return lines.join('\n');
  }
  async function filesFor(node) {
    const out = [];
    for (const f of neighbors(node.id, 'file')) {
      if (!f.data.file) continue;
      try { out.push({ box: nodeLabel(f), ...(await fileInfo(f.data.file)), share: f.data.share || 'auto' }); } catch (e) { out.push({ box: nodeLabel(f), error: e.message }); }
    }
    return out;
  }
  async function filesBlock(files) {
    if (!files.length) return '';
    const parts = [];
    for (const f of files) {
      if (f.error) { parts.push(`- ${f.box}: unavailable (${f.error})`); continue; }
      const paste = !f.isDir && f.text && (f.share === 'content' || (f.share === 'auto' && f.size <= 60000));
      if (paste) {
        try { const r = readText(f.path, 60000); parts.push(`### ${f.box}: ${f.path}\n${r.content}${r.truncated ? '\n(truncated)' : ''}`); continue; } catch {}
      }
      parts.push(`- ${f.box}: ${f.isDir ? 'folder' : 'file'} at ${f.path}. You have read access: open it with your tools.`);
    }
    return `\n## Files you can use (and upload with your browser)\n${parts.join('\n')}`;
  }
  // shell commands and file writes in one workspace folder, when the founder allowed it on the box
  // on by default; "shell": "off" turns it off. Default folder: one per company, shared by its agents
  const shellOf = (d) => (d?.provider === 'mock' || d?.shell === 'off' ? null
    : { folder: String(d?.shellFolder || '').trim() || `lab-${companyId || 'main'}`, commands: String(d?.shellCommands || '') });
  function shellBlock(d) {
    const sh = shellOf(d);
    if (!sh) return `\n## Shell and files\nYou can't run shell commands or write files. If the task needs it, message the founder: they can allow it on your box (Shell & files).`;
    const where = path.join(workDir || path.join(dataDir, 'workspace'), sh.folder.replace(/^[\\/]*workspace[\\/]/i, ''));
    const cmds = sh.commands.split(/[\s,]+/).filter(Boolean);
    return `\n## Shell and files\nThe founder allowed you to write files and run shell commands in ${where} (your working folder${d.provider === 'claude' ? '' : ' for this turn'}). Work only inside it.${cmds.length ? ` Allowed commands: ${cmds.join(', ')}${d.provider === 'claude' ? ' (other commands are refused)' : ''}.` : ' You may run any command (git, curl, compilers, cmake, wsl, ssh...).'} Never delete files or folders (rm, del, Remove-Item, git clean...), never force-push, never use sudo or change system settings: if something must be deleted, ask the founder. Don't delete or change anything outside that folder, and ask the founder before anything that costs money, uses credentials or reaches other machines than the ones they named.`;
  }
  function browserBlock(d) {
    const m = browserMode(d);
    if (m === 'own') return `\n## Your web browser\nYou have your own web browser (the "browser" tools). Use it when the task needs the web. It keeps its logins between turns. If a site needs a login you don't have, don't guess credentials: message the founder which site needs a login (they can log in from your browser panel), and carry on with what you can do.\nIf a page asks you to prove you are human (a CAPTCHA, a Cloudflare check), don't try to get past it: message the founder which page it is (they can complete it themselves), and carry on with something else.\nUploads: give the browser's file upload tool the full path of the file. Upload only files listed in "Files you can use", files of the company folder (${companyDir}), or files the founder named.`;
    return '';
  }
  const fmtInbox = (inbox) => inbox.map((m) => `### ${m.kind === 'decision' ? 'Decision' : 'Message'} from ${m.from.name}\n${m.text}`).join('\n\n');
  const REPLY_FORMAT = `Reply with ONE JSON object and nothing else (no code fence):
{"summary": "one line: what you did this turn", "work": "your current work product (full text), or a short status if you are mid-way", "messages": [{"to": "<contact name>", "text": "..."}], "status": "continue" | "wait" | "done", "wake_in_minutes": 0}
- "continue": you need another turn right away to keep working (multi-step work, research).
- "wait": you are waiting for a reply or for inputs; you wake up when a message arrives.
- "done": nothing left to do for now; you wake up when someone messages you.
- "wake_in_minutes" (optional, 1 to 10080): also wake me up after this delay even if nobody writes, for a follow-up (check results, retry later, a recurring task). 0 or absent: no scheduled wake-up.
- Message only your contacts, by their exact name. Don't send acknowledgements or small talk: every message wakes its recipient and costs a turn.`;

  function journalBlock(b) {
    const j = (b.journal || []).slice(-8);
    if (!j.length) return '';
    return `\n## Your journal (your earlier turns)\n${j.map((t) => `- Turn ${t.turn} (${t.at.slice(0, 16).replace('T', ' ')}): ${t.summary}${t.sent?.length ? `. Sent: ${t.sent.map((s) => `to ${s.to}: "${cut(s.text, 160)}"`).join('; ')}` : ''}`).join('\n')}${b.output ? `\n\nYour latest work:\n${cut(b.output, 3000)}` : ''}`;
  }
  const WHY = {
    continue: 'No new messages: you asked to keep working. Continue where you left off.',
    scheduled: 'No new messages: this is the follow-up you scheduled. Do it now.',
    founder: 'The founder woke you up: check where things stand and carry on with your work.',
    retry: 'Your previous turn did not complete (error or quota). Do it again.',
    resume: 'The company was restarted while you were working. Check where you are and carry on.',
    restarted: 'The founder restarted you: your previous turn got stuck and was stopped, and you start a new conversation (your journal below is your memory). Check where you are and carry on, in smaller steps.',
  };

  async function agentPrompt(node, b, inbox, kickoff, why, resumed, files) {
    const d = node.data, max = co.settings.maxTurns;
    const news = [
      kickoff ? 'The company starts now: begin your part of the mission.' : '',
      inbox.length ? fmtInbox(inbox) : '',
      !kickoff && !inbox.length ? WHY[why] || WHY.continue : '',
    ].filter(Boolean).join('\n\n');
    const turnLine = `\n## Your turn (${b.turns}${max ? ` of at most ${max}` : ''})\nDo the work this turn needs (use your tools if useful), then reply.\n${REPLY_FORMAT}`;
    if (resumed) {
      return [`## New since your last turn (${new Date().toString()})\n${news}`, `\n## Your contacts\n${contactsBlock(node)}`, turnLine].join('\n');
    }
    return [
      `You are "${nodeLabel(node)}"${d.role ? `, ${d.role}` : ''}${d.department ? `, in the ${d.department} department` : ''}, an autonomous agent in a company made of AI agents, supervised by a human founder. You run continuously, like an employee: at each turn you read what is new, do your work, then reply with messages for your contacts and your status. You keep your memory between turns. There is no turn limit, but every turn costs quota: take turns only when there is real work to do.`,
      d.instructions?.trim() ? `\n## Your instructions\n${d.instructions.trim()}` : '',
      `\n## Company mission\n${mission()}`,
      `\n## Your contacts (two-way: they can message you too)\n${contactsBlock(node)}`,
      await filesBlock(files),
      browserBlock(d),
      shellBlock(d),
      journalBlock(b),
      `\n## New since your last turn (${new Date().toString()})\n${news}`,
      turnLine,
    ].join('\n');
  }

  // ---------- turns ----------
  const track = (id, child) => { if (!co.children.has(id)) co.children.set(id, new Set()); co.children.get(id).add(child); };
  async function call(boxId, params) {
    const gen = co.boxes[boxId]?.gen; // a turn restarted by the founder doesn't start its queued calls
    // live activity on the box ("running `make`", "thinking"...); a council's members share the box's line
    const live = (a) => { if (co.boxes[boxId]?.gen === gen && co.boxes[boxId]?.running) patchBox(boxId, { activity: a }); };
    const t = Date.now();
    live({ step: `waiting for a free ${params.provider} slot`, stepAt: t, lastAt: t, tool: false, queued: true });
    return withSlot(params.provider, () => (co.status !== 'running' || shuttingDown || co.boxes[boxId]?.gen !== gen ? { error: 'Stopped' } : runAgent({ ...params, onActivity: live }, (c) => track(boxId, c))));
  }

  async function agentTurn(node, b, inbox, kickoff, why) {
    const d = node.data;
    const files = await filesFor(node);
    const access = {
      dirs: files.filter((f) => !f.error).map((f) => f.dir),
      images: files.filter((f) => !f.error && f.image).map((f) => f.path),
    };
    const bm = browserMode(d);
    const browser = bm === 'off' ? null : { mode: bm, box: browserKey(node.id), label: nodeLabel(node) };
    const s = sessions[node.id];
    const canResume = s && s.provider === d.provider && s.id && d.provider !== 'mock' && !noResume[d.provider];
    let prompt = await agentPrompt(node, b, inbox, kickoff, why, canResume, files);
    let r = await call(node.id, { provider: d.provider, model: d.model, effort: d.effort, prompt, ...access, browser, shell: shellOf(d), timeoutMs: turnTimeoutMs(d), session: canResume ? s.id : null });
    if (canResume && r.error && co.status === 'running' && !shuttingDown && !LIMIT_RE.test(r.error)) {
      // the CLI could not resume its conversation: start a new one, with the journal
      if (/unexpected argument|unrecognized|unknown (flag|option|argument)|Usage:/i.test(r.error)) noResume[d.provider] = true; // this CLI version can't resume this way
      delete sessions[node.id];
      patchBox(node.id, { phase: 'starting a new conversation' });
      prompt = await agentPrompt(node, b, inbox, kickoff, why, false, files);
      r = await call(node.id, { provider: d.provider, model: d.model, effort: d.effort, prompt, ...access, browser, shell: shellOf(d), timeoutMs: turnTimeoutMs(d), session: null });
    }
    if (r.sessionId && d.provider !== 'mock') { sessions[node.id] = { provider: d.provider, id: r.sessionId, at: new Date().toISOString() }; saveSessions(); }
    if (r.error) { const e = new Error(r.error); e.fatal = !!r.fatal; throw e; }
    return { reply: parseTurnReply(r.text), usage: r.usage };
  }

  async function councilTurn(node, b, inbox, kickoff) {
    const d = node.data;
    const members = (d.members || []).slice(0, 4);
    if (members.length < 2) throw new Error('A council needs at least 2 members.');
    const rounds = Math.max(1, Math.min(3, Number(d.rounds) || 1));
    const name = nodeLabel(node);
    const labels = members.map((p, i) => `Member ${LETTERS[i]} (${LABEL[p] || p}${d.models?.[i] ? ' ' + d.models[i] : ''})`);
    const files = await filesFor(node);
    const base = [
      `## Company mission\n${mission()}`,
      await filesBlock(files),
      inbox.length ? `\n## Submitted to the council\n${fmtInbox(inbox)}` : '',
      `\n## Question for the council\n${d.question?.trim() || (inbox.length ? 'Answer what was submitted and decide.' : 'Decide how to carry out the mission.')}`,
    ].join('\n');
    const access = { dirs: files.filter((f) => !f.error).map((f) => f.dir), images: files.filter((f) => !f.error && f.image).map((f) => f.path) };
    let prev = null;
    const transcript = [];
    for (let r = 1; r <= rounds; r++) {
      patchBox(node.id, { phase: `debate ${r}/${rounds}` });
      const prompts = members.map((p, i) => {
        const intro = `You are ${labels[i]}, sitting on "${name}", a council of AI models from different labs inside a company made of AI agents.\n\n${base}`;
        if (r === 1) return `${intro}\n\n## Debate round 1 of ${rounds}\nGive your independent answer. Be specific, state your assumptions. Under ~300 words. Plain text.`;
        const others = prev.map((t, j) => `### ${labels[j]}${j === i ? ' (you)' : ''}\n${t}`).join('\n\n');
        return `${intro}\n\n## Debate round ${r} of ${rounds}\nPrevious round answers:\n\n${others}\n\nChallenge what you disagree with, acknowledge good points, then give your revised answer. Say if you changed your mind. Under ~300 words. Plain text.`;
      });
      const settled = await Promise.allSettled(members.map((p, i) => call(node.id, { provider: p, model: d.models?.[i] || '', effort: d.efforts?.[i] || '', prompt: prompts[i], ...access })
        .then((x) => { if (x.error) throw new Error(x.error); return x; })));
      if (co.status !== 'running' || shuttingDown) throw new Error('Stopped');
      const answers = settled.map((x) => (x.status === 'fulfilled' ? x.value.text : `(no answer: ${x.reason?.message || 'error'})`));
      if (settled.every((x) => x.status === 'rejected')) throw new Error(`Every council member failed: ${settled[0].reason?.message || 'error'}`);
      transcript.push({ round: r, answers: members.map((p, i) => ({ label: labels[i], provider: p, text: answers[i] })) });
      prev = answers;
      patchBox(node.id, { transcript: [...transcript] });
    }
    patchBox(node.id, { phase: 'chair is writing' });
    const chair = d.chairman || members[0];
    const c = await call(node.id, { provider: chair, model: d.chairModel || '', effort: d.chairEffort || '', ...access,
      prompt: `You chair "${name}", a council of AI models inside a company made of AI agents. The members debated over ${rounds} round(s).\n\n${base}\n\n## Final answers of the members\n\n${prev.map((t, j) => `### ${labels[j]}\n${t}`).join('\n\n')}\n\n## Your task\nWrite the council's decision: 1) Consensus, 2) Remaining disagreements, 3) Final decision (concrete and actionable). Under ~400 words. Plain text.` });
    if (c.error) throw new Error(c.error);
    transcript.push({ round: 'decision', answers: [{ label: `Chair (${LABEL[chair] || chair})`, provider: chair, text: c.text }] });
    // the decision goes back to whoever asked, and to linked outputs
    const askers = [...new Set(inbox.filter((m) => m.from.id !== 'founder').map((m) => m.from.id))].map((id) => co.byId[id]).filter(Boolean);
    const founderAsked = inbox.some((m) => m.from.id === 'founder');
    const targets = askers.length ? askers : kickoff ? neighbors(node.id, 'agent') : [];
    const messages = [...targets, ...neighbors(node.id, 'result')].map((t) => ({ to: t.id, text: c.text }));
    if (founderAsked) messages.push({ to: 'founder', text: c.text });
    return { reply: { summary: `Decision on ${inbox.length ? inbox.map((m) => m.from.name).join(', ') + "'s question" : 'the mission'}`, work: c.text, messages, status: 'done', wakeIn: 0 }, transcript, kind: 'decision' };
  }

  async function runTurn(id) {
    const node = co.byId[id], b = co.boxes[id];
    const inbox = b.inbox || [], kickoff = !!b.kickoff, why = b.wakeReason || 'continue';
    const gen = (b.gen = (b.gen || 0) + 1); // restart() moves gen on: this turn's late result is then ignored
    b.inflight = { inbox, kickoff };
    b.inbox = []; b.kickoff = false; b.wantsTurn = false; b.wakeReason = null; b.wakeAt = null; b.restUntil = null; b.running = true;
    armTimer(id);
    b.turns = (b.turns || 0) + 1;
    const t0 = Date.now();
    patchBox(id, { status: 'working', startedAt: t0, phase: null, error: null, turns: b.turns, pending: 0, wakeAt: null, restUntil: null });
    try {
      const res = node.type === 'council' ? await councilTurn(node, b, inbox, kickoff) : await agentTurn(node, b, inbox, kickoff, why);
      if (b.gen !== gen) return; // restarted by the founder meanwhile
      if (co.status !== 'running' || shuttingDown) throw new Error('Stopped');
      const { reply } = res;
      const sent = [];
      for (const m of reply.messages) {
        const to = m.to === 'founder' ? 'founder' : typeof m.to === 'string' && co.byId[m.to] && co.nb[id]?.has(m.to) ? co.byId[m.to] : findContact(id, m.to);
        if (!to) { post({ from: node, to: 'founder', text: `(could not deliver to "${m.to}", not a contact)\n${m.text}`, kind: 'note' }); continue; }
        post({ from: node, to, text: m.text, kind: res.kind || (to !== 'founder' && to.type === 'result' ? 'deliverable' : 'message') });
        sent.push({ to: to === 'founder' ? 'founder' : nodeLabel(to), text: m.text });
      }
      const entry = {
        turn: b.turns, at: new Date().toISOString(), summary: reply.summary || '(no summary)', status: reply.status,
        sent, received: inbox.map((m) => ({ from: m.from.name, text: cut(m.text, 2000) })), work: reply.work, transcript: res.transcript || null,
      };
      b.journal = [...(b.journal || []), entry].slice(-40);
      memory[id] = b.journal.map(({ work, transcript, ...x }) => x).slice(-20);
      saveMemory();
      b.inflight = null; b.retries = 0;
      if (reply.status === 'continue') { b.wantsTurn = true; b.wakeReason = 'continue'; }
      if (reply.wakeIn && reply.status !== 'continue') { b.wakeAt = Date.now() + reply.wakeIn * 60000; b.wakeReason = 'scheduled'; }
      const st = reply.status === 'continue' ? 'continuing' : b.wakeAt ? 'sleeping' : reply.status === 'wait' ? 'waiting' : 'done';
      patchBox(id, {
        status: st, phase: null, ms: Date.now() - t0, summary: reply.summary, output: reply.work || b.output || '', usage: res.usage || null,
        history: b.journal, transcript: res.transcript || null, unparsed: !!reply.unparsed, wakeAt: b.wakeAt || null, error: null,
      });
    } catch (e) {
      if (b.gen !== gen) return; // restarted by the founder: the new turn is already on its way
      if (shuttingDown) return; // the state was saved with this turn's messages: it is redone after the restart
      if (co.status !== 'running' || e.message === 'Stopped') {
        b.inflight = null;
        patchBox(id, { status: 'stopped', error: null, phase: null, ms: Date.now() - t0 });
      } else {
        // nothing is lost: the messages go back to the inbox and the turn is retried later
        b.inbox = [...inbox, ...(b.inbox || [])]; b.kickoff = b.kickoff || kickoff; b.inflight = null;
        b.retries = (b.retries || 0) + 1;
        const limit = LIMIT_RE.test(e.message);
        if (e.fatal) { // a setup problem only the founder can fix: say it once, don't retry
          b.retries = 0;
          patchBox(id, { status: 'error', error: e.message, phase: null, ms: Date.now() - t0, pending: b.inbox.length });
          post({ from: node, to: 'founder', text: e.message, kind: 'note' });
        } else if (limit || b.retries <= RETRY_MS.length) {
          const wait = (limit ? Math.min(60, 5 * 2 ** Math.min(b.retries - 1, 4)) * 60000 : RETRY_MS[b.retries - 1]) * TIME_SCALE;
          b.restUntil = Date.now() + wait; b.wantsTurn = true; b.wakeReason = 'retry';
          patchBox(id, { status: 'resting', error: e.message, phase: null, ms: Date.now() - t0, restUntil: b.restUntil, pending: b.inbox.length, limit });
        } else {
          b.retries = 0;
          patchBox(id, { status: 'error', error: e.message, phase: null, ms: Date.now() - t0, pending: b.inbox.length });
        }
      }
    } finally {
      if (b.gen === gen) {
      b.running = false;
      patchBox(id, { activity: null });
      co.children.delete(id);
      if (!shuttingDown) { armTimer(id); persist(); pump(); }
      }
    }
  }

  function eligible(b) {
    return (b.kickoff || b.wantsTurn || (b.inbox || []).length) && !b.running && b.status !== 'error' && !(b.restUntil > Date.now());
  }
  function pump() {
    if (co.status !== 'running' || shuttingDown) return;
    const max = co.settings.maxTurns || 0;
    for (const [id, b] of Object.entries(co.boxes)) {
      const node = co.byId[id];
      if (!node || !isActor(node) || !eligible(b)) continue;
      if (max && (b.turns || 0) >= max) {
        if (!b.limitHit) { b.limitHit = true; patchBox(id, { status: 'limit', phase: null }); }
        continue;
      }
      runTurn(id);
    }
    const quiet = !Object.values(co.boxes).some((b) => b.running);
    if (quiet !== co.quiet) {
      setCompany({ quiet });
      if (quiet) checkpoint('checkpoint');
    }
  }

  // the run in the history (data/runs) is updated each time the company goes quiet, and when it stops
  function checkpoint(reason) {
    try {
      saveRun({
        id: co.runId, kind: 'company', startedAt: co.startedAt, finishedAt: new Date().toISOString(), reason,
        boxes: co.graph.nodes.filter((n) => n.type !== 'goal').map((n) => {
          const b = co.boxes[n.id] || {};
          return { id: n.id, name: nodeLabel(n), type: n.type, role: n.data.role || '', department: n.data.department || '', provider: n.data.provider || '',
            status: b.status || 'idle', round: b.turns || 0, output: b.output || '', error: b.error || '', summary: b.summary || '' };
        }).filter((x) => x.status !== 'idle' || x.output),
        messages: co.messages.slice(-500),
      });
    } catch {}
    persist();
  }

  // ---------- public API ----------
  function prepare(nodes, edges, settings, { fresh }) {
    loadGraph(nodes, edges);
    const mt = settings?.maxTurns ?? defaults.maxTurns ?? 0;
    co.settings = { maxTurns: Math.max(0, Number(mt) || 0) };
    const old = co.boxes;
    co.boxes = {};
    for (const n of nodes) {
      const prev = old[n.id] || {};
      co.boxes[n.id] = fresh
        ? { ...newBox(n), journal: prev.journal || memory[n.id] || [] }
        : { ...newBox(n), ...prev, inbox: prev.inbox || [], limitHit: false, running: false, activity: null, // unread messages stay
          status: ['error', 'stopped', 'limit', 'working', 'queued'].includes(prev.status) ? 'done' : prev.status || newBox(n).status };
    }
    if (fresh) co.messages = [];
  }
  function snapshot() {
    const boxes = {};
    for (const [id, b] of Object.entries(co.boxes)) {
      const { inbox, inflight, running, wantsTurn, kickoff, limitHit, journal, wakeReason, ...rest } = b;
      boxes[id] = { ...rest, pending: (inbox || []).length };
    }
    return { company: companyInfo(), boxes, messages: co.messages.slice(-300) };
  }
  function begin(fresh) {
    if (fresh || !co.runId) co.runId = new Date().toISOString().replace(/[:.]/g, '-') + (companyId ? `-${companyId}` : '');
    setCompany({ status: 'running', quiet: false, startedAt: fresh || !co.startedAt ? new Date().toISOString() : co.startedAt, finishedAt: null, reason: '' });
    for (const id of Object.keys(co.boxes)) armTimer(id);
    emit({ type: 'snapshot', ...snapshot() });
  }

  // the canvas is the reference: new links and boxes are usable right away, even mid-run
  function updateGraph(nodes, edges) {
    if (!Array.isArray(nodes) || !Array.isArray(edges)) return;
    loadGraph(nodes, edges);
    for (const n of nodes) if (!co.boxes[n.id]) co.boxes[n.id] = newBox(n);
    persist();
  }
  const syncGraph = (nodes, edges, settings) => {
    if (!nodes) return;
    if (co.status === 'idle') prepare(nodes, edges, settings, { fresh: false });
    else updateGraph(nodes, edges);
  };

  // after a restart: carry on where the company was
  if (saved?.resume && co.graph.nodes.length) {
    for (const b of Object.values(co.boxes)) {
      if (b.inflight) { b.inbox = [...(b.inflight.inbox || []), ...(b.inbox || [])]; b.kickoff = b.kickoff || b.inflight.kickoff; delete b.inflight; }
      if (b.status === 'working' || b.status === 'queued') { b.status = 'queued'; if (!(b.inbox || []).length && !b.kickoff) { b.wantsTurn = true; b.wakeReason = 'resume'; } }
    }
    setTimeout(() => { if (co.status === 'idle') { begin(false); pump(); } }, 1500);
  }

  return {
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    snapshot,
    start({ nodes, edges, settings }) {
      if (co.status !== 'idle') throw new Error('The company is already running');
      prepare(nodes, edges, settings, { fresh: true });
      // who starts: agents and councils linked to a goal; if none is, every agent
      const goals = nodes.filter((n) => n.type === 'goal').map((n) => n.id);
      let starters = nodes.filter((n) => isActor(n) && goals.some((g) => co.nb[n.id].has(g)));
      if (!starters.length) starters = nodes.filter((n) => n.type === 'agent');
      if (!starters.length) throw new Error('Add at least one agent box');
      starters.forEach((n) => { co.boxes[n.id].kickoff = true; co.boxes[n.id].status = 'queued'; });
      begin(true);
      pump();
    },
    // a message from the founder; if the company is stopped, it starts again for it
    message({ to, text, nodes, edges, settings }) {
      if (co.status === 'stopping') throw new Error('The company is stopping');
      syncGraph(nodes, edges, settings);
      const target = co.byId[to];
      if (!target) throw new Error('Unknown box');
      if (!isActor(target)) throw new Error('Messages go to agents and councils');
      const b = co.boxes[to] || (co.boxes[to] = newBox(target));
      if (b.status === 'error' || b.status === 'limit') b.status = 'waiting';
      if (b.restUntil && !b.limit) { b.restUntil = null; } // an error rest ends when the founder writes; a quota rest doesn't
      post({ from: 'founder', to: target, text });
      if (co.status === 'idle') begin(false);
      armTimer(to);
      pump();
    },
    wake({ id, nodes, edges, settings }) {
      if (co.status === 'stopping') throw new Error('The company is stopping');
      syncGraph(nodes, edges, settings);
      const b = co.boxes[id], node = co.byId[id];
      if (!b || !node || !isActor(node)) throw new Error('Only agents and councils can be woken');
      if (b.running) throw new Error('It is already working');
      b.wantsTurn = true; b.wakeReason = b.wakeReason || 'founder'; b.limitHit = false; b.restUntil = null;
      if (['error', 'limit'].includes(b.status)) b.status = 'waiting';
      if (node.type === 'council' && !(b.inbox || []).length) b.kickoff = true;
      if (co.status === 'idle') begin(false);
      armTimer(id);
      pump();
    },
    // A stuck turn: its CLI is ended, its messages go back to its inbox, and it starts again on a new
    // conversation (its journal is kept). Works when it is idle too (a fresh start).
    restart({ id, nodes, edges, settings }) {
      if (co.status === 'stopping') throw new Error('The company is stopping');
      syncGraph(nodes, edges, settings);
      const b = co.boxes[id], node = co.byId[id];
      if (!b || !node || !isActor(node)) throw new Error('Only agents and councils can be restarted');
      if (b.running) {
        b.gen = (b.gen || 0) + 1;
        for (const c of co.children.get(id) || []) killTree(c);
        co.children.delete(id);
        if (b.inflight) { b.inbox = [...(b.inflight.inbox || []), ...(b.inbox || [])]; b.kickoff = b.kickoff || b.inflight.kickoff; b.inflight = null; }
        b.running = false;
      }
      delete sessions[id]; saveSessions();
      b.retries = 0; b.limitHit = false; b.restUntil = null; b.wakeAt = null;
      b.wantsTurn = true; b.wakeReason = 'restarted';
      if (node.type === 'council' && !(b.inbox || []).length) b.kickoff = true;
      patchBox(id, { status: 'queued', phase: 'restarting', activity: null, error: null, restUntil: null, wakeAt: null, pending: (b.inbox || []).length });
      if (co.status === 'idle') begin(false);
      armTimer(id); persist(); pump();
    },
    async stop() {
      if (co.status !== 'running') return;
      setCompany({ status: 'stopping' });
      clearTimers();
      for (const b of Object.values(co.boxes)) { b.inbox = []; b.wantsTurn = false; b.kickoff = false; b.wakeAt = null; b.restUntil = null; b.wakeReason = null; }
      // close the working agents' browsers properly first (so their logins are saved), then end the CLIs
      const busy = [...co.children.keys()];
      await Promise.race([Promise.all(busy.map((id) => closeBrowser(id))), new Promise((r) => setTimeout(r, 5000))]);
      for (const set of co.children.values()) for (const c of set) killTree(c);
      setTimeout(() => {
        for (const [id, b] of Object.entries(co.boxes)) {
          if (b.running || ['queued', 'continuing', 'sleeping', 'resting'].includes(b.status)) patchBox(id, { status: 'stopped', phase: null, wakeAt: null, restUntil: null, pending: 0 });
        }
        setCompany({ status: 'idle', quiet: true, finishedAt: new Date().toISOString(), reason: 'stopped' });
        checkpoint('stopped');
      }, 1500);
    },
    // server shutting down, step 1: no new turn starts, and turns that end now are kept for after the restart
    freeze() { shuttingDown = true; clearTimers(); },
    // step 2: save everything, including the turns in progress, so they are redone after the restart
    shutdown() {
      const wasRunning = co.status === 'running';
      shuttingDown = true;
      clearTimers();
      for (const b of Object.values(co.boxes)) {
        if (b.inflight) {
          b.inbox = [...b.inflight.inbox, ...(b.inbox || [])]; b.kickoff = b.kickoff || b.inflight.kickoff;
          if (!b.inbox.length && !b.kickoff) { b.wantsTurn = true; b.wakeReason = 'resume'; }
          b.status = 'queued';
          delete b.inflight;
        }
      }
      for (const set of co.children.values()) for (const c of set) killTree(c);
      clearTimeout(persistTimer);
      try { fs.writeFileSync(STATE, stateJson(wasRunning)); } catch {}
      try { fs.writeFileSync(MEMORY, JSON.stringify(memory)); fs.writeFileSync(SESSIONS, JSON.stringify(sessions, null, 1)); } catch {}
    },
    // the canvas changed while the company runs: new links and boxes are usable right away
    update({ nodes, edges }) {
      updateGraph(nodes, edges);
      if (co.status === 'running') pump();
    },
    info() {
      const working = Object.values(co.boxes).filter((b) => b.running).length;
      const founder = co.messages.filter((m) => m.to.id === 'founder').slice(-99).map((m) => m.id);
      const last = co.messages.length ? co.messages[co.messages.length - 1].at : null;
      return { status: co.status, quiet: co.quiet, working, founder, lastMessageAt: last };
    },
    forget(id) {
      delete sessions[id]; delete memory[id]; saveSessions(); saveMemory();
      if (co.boxes[id]) { co.boxes[id].journal = []; patchBox(id, { history: [], output: '', summary: '' }); }
    },
    reset() {
      if (co.status !== 'idle') throw new Error('Stop the company first');
      co.boxes = {}; co.messages = [];
      persist();
      emit({ type: 'snapshot', ...snapshot() });
    },
  };
}

module.exports = { createRuntime, parseTurnReply };
