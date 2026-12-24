// My agent company, local server. Zero dependencies: `node server.js`
// Runs your installed CLIs (Claude Code, Codex, Antigravity CLI for Gemini) and serves the canvas.

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn, execFile } = require('child_process');
const net = require('net');

const ROOT = __dirname;
const IS_WIN = process.platform === 'win32';
const HOME = os.homedir();
const LOCAL = process.env.LOCALAPPDATA || path.join(HOME, 'AppData', 'Local');
const ROAMING = process.env.APPDATA || path.join(HOME, 'AppData', 'Roaming');
const LEGACY_DATA = path.join(ROOT, 'data'); // before v0.9, data lived next to the app

// ---------- config ----------
const DEFAULTS = {
  port: 4321,
  timeoutSec: 86400, // 24 h per turn; each agent can have its own (Timeout in its panel)
  maxParallelPerProvider: 2,
  providers: {
    claude: { label: 'Claude', command: 'claude', extraArgs: [], defaultModel: '', usageApi: true, budget: { window: '5h', runs: 0, tokens: 0 } },
    codex: { label: 'GPT (Codex)', command: 'codex', extraArgs: [], defaultModel: '', budget: { window: '5h', runs: 0, tokens: 0 } },
    gemini: { label: 'Gemini (Antigravity)', command: 'agy', extraArgs: [], defaultModel: '', budget: { window: '24h', runs: 0, tokens: 0 } },
    mock: { label: 'Mock (free)', budget: { window: '5h', runs: 0, tokens: 0 } },
  },
};
function loadConfig() {
  let user = {};
  try { user = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8')); }
  catch (e) { if (e.code !== 'ENOENT') console.warn('config.json ignored:', e.message); }
  const cfg = { ...DEFAULTS, ...user, providers: { ...DEFAULTS.providers } };
  for (const [k, v] of Object.entries(user.providers || {})) {
    cfg.providers[k] = { ...(DEFAULTS.providers[k] || {}), ...v, budget: { ...(DEFAULTS.providers[k]?.budget || {}), ...(v.budget || {}) } };
  }
  // Gemini CLI was shut down for individual users in June 2026: Gemini boxes run the Antigravity CLI.
  if (/^gemini(\.cmd)?$/i.test(cfg.providers.gemini.command || '')) cfg.providers.gemini = { ...cfg.providers.gemini, command: 'agy', label: 'Gemini (Antigravity)' };
  return cfg;
}
const cfg = loadConfig();

// ---------- data folder ----------
// Logins, memory, company state and files live in one folder per user, outside the app folder, so they
// survive updates wherever the new version is unzipped: %LOCALAPPDATA%\AgentCompany on Windows.
function dataDir() {
  if (process.env.AGENTCO_DATA) return path.resolve(process.env.AGENTCO_DATA);
  if (cfg.dataDir) return path.resolve(ROOT, cfg.dataDir);
  if (IS_WIN) return path.join(LOCAL, 'AgentCompany');
  if (process.platform === 'darwin') return path.join(HOME, 'Library', 'Application Support', 'AgentCompany');
  return path.join(process.env.XDG_DATA_HOME || path.join(HOME, '.local', 'share'), 'agent-company');
}
const DATA = dataDir();
const keptInLegacy = new Set(); // items that could not be moved (a browser still open on that profile): used where they are
function migrateLegacyData() {
  if (path.resolve(LEGACY_DATA) === path.resolve(DATA) || !fs.existsSync(LEGACY_DATA)) return;
  fs.mkdirSync(DATA, { recursive: true });
  const moved = [];
  const move = (src, dst) => {
    if (fs.existsSync(dst)) return;
    try { fs.renameSync(src, dst); moved.push(path.relative(LEGACY_DATA, src)); }
    catch (e) {
      if (e.code === 'EXDEV') { // another drive: copy, then remove
        try { fs.cpSync(src, dst, { recursive: true }); fs.rmSync(src, { recursive: true, force: true }); moved.push(path.relative(LEGACY_DATA, src)); return; } catch {}
      }
      keptInLegacy.add(path.relative(LEGACY_DATA, src));
    }
  };
  for (const name of fs.readdirSync(LEGACY_DATA)) {
    const src = path.join(LEGACY_DATA, name), dst = path.join(DATA, name);
    let dir = false; try { dir = fs.statSync(src).isDirectory(); } catch {}
    if (dir && fs.existsSync(dst) && ['browsers', 'company', 'runs'].includes(name)) {
      for (const sub of fs.readdirSync(src)) move(path.join(src, sub), path.join(dst, sub));
    } else move(src, dst);
  }
  const rmEmpty = (d) => { try { for (const x of fs.readdirSync(d)) { const f = path.join(d, x); if (fs.statSync(f).isDirectory()) rmEmpty(f); } if (!fs.readdirSync(d).length) fs.rmdirSync(d); } catch {} };
  rmEmpty(LEGACY_DATA);
  if (moved.length) console.log(`  Moved your data (${moved.length} items) from ${LEGACY_DATA} to ${DATA}`);
  if (keptInLegacy.size) console.log(`  Left in ${LEGACY_DATA} for now (in use): ${[...keptInLegacy].join(', ')}. Close the agents' browsers and restart to move them.`);
}
migrateLegacyData();
const WORK = path.join(DATA, 'workspace');
const LEDGER = path.join(DATA, 'usage.jsonl');
const REPORTED = path.join(DATA, 'reported.json');
fs.mkdirSync(WORK, { recursive: true });
const INSTALL_HINT = {
  claude: 'Install Claude Code (https://claude.com/claude-code), then run `claude` once to sign in.',
  codex: 'Install the Codex CLI: `npm i -g @openai/codex` (it reuses the Codex app login in ~/.codex).',
  gemini: 'Install the Antigravity CLI (Windows: `curl -fsSL https://antigravity.google/cli/install.cmd -o install.cmd && install.cmd && del install.cmd`), then run `agy` once to sign in.',
};
const PORT = Number(process.env.PORT || cfg.port);

// ---------- process helpers ----------
function quoteWin(a) {
  a = String(a);
  return a === '' || /[\s"&|<>^()%!,;]/.test(a) ? '"' + a.replace(/"/g, '""') + '"' : a;
}
function killTree(child) {
  if (!child || child.exitCode !== null) return;
  if (IS_WIN) execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'], () => {});
  else { try { child.kill('SIGTERM'); } catch {} }
}
// The app runs on the logins of your CLIs (your subscriptions), not on API keys. But `claude -p` always uses
// ANTHROPIC_API_KEY when that variable is set, even if you are logged in with a subscription: the turn is then
// charged to the API account, and fails with "Credit balance is too low" when that account has no credit.
// So that variable is not handed to the CLIs, unless "useApiKey": true is set under "claude" in config.json.
const hasApiKeyVar = () => Object.keys(process.env).some((k) => k.toUpperCase() === 'ANTHROPIC_API_KEY');
function childEnv() {
  const env = { ...process.env, NO_COLOR: '1', FORCE_COLOR: '0' };
  if (!cfg.providers.claude?.useApiKey) for (const k of Object.keys(env)) if (k.toUpperCase() === 'ANTHROPIC_API_KEY') delete env[k];
  return env;
}
function runProcess(cmd, args, { input = '', cwd = WORK, timeoutMs, onSpawn, onStdout, onStderr } = {}) {
  const useShell = IS_WIN && /\.(cmd|bat)$/i.test(cmd);
  return new Promise((resolve) => {
    const opts = { cwd, env: childEnv(), windowsHide: true };
    let child;
    try {
      // npm-installed CLIs are .cmd shims on Windows, which need a shell. Real .exe files are spawned directly.
      child = useShell
        ? spawn([cmd, ...args].map(quoteWin).join(' '), { ...opts, shell: true })
        : spawn(cmd, args, opts);
    } catch (e) { return resolve({ code: -1, stdout: '', stderr: String(e.message) }); }
    onSpawn && onSpawn(child);
    let stdout = '', stderr = '', timedOut = false;
    child.stdout.on('data', (d) => { stdout += d; onStdout?.(String(d)); });
    child.stderr.on('data', (d) => { stderr += d; onStderr?.(String(d)); });
    const timer = setTimeout(() => { timedOut = true; killTree(child); }, timeoutMs || cfg.timeoutSec * 1000);
    child.on('error', (e) => { stderr += '\n' + e.message; });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr: timedOut ? stderr + '\n[timed out]' : stderr });
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

// ---------- parsing helpers ----------
function jsonLines(text) {
  const out = [];
  for (const line of String(text).split(/\r?\n/)) {
    const s = line.trim();
    if (!s.startsWith('{')) continue;
    try { out.push(JSON.parse(s)); } catch {}
  }
  return out;
}
function bigJson(text) {
  try { return JSON.parse(text); } catch {}
  const a = text.indexOf('{'), b = text.lastIndexOf('}');
  if (a >= 0 && b > a) { try { return JSON.parse(text.slice(a, b + 1)); } catch {} }
  return null;
}
const num = (v) => (typeof v === 'number' && isFinite(v) ? v : null);
function fmtWindow(min) {
  if (!min) return null;
  if (min % 10080 === 0) return min === 10080 ? 'week' : `${min / 10080}w`;
  if (min % 1440 === 0) return `${min / 1440}d`;
  if (min % 60 === 0) return `${min / 60}h`;
  return `${min}m`;
}
function resetTime(o, base = Date.now()) {
  const r = o.resets_at ?? o.resetsAt ?? o.reset_at ?? o.resetAt;
  if (typeof r === 'number') return new Date(r < 1e12 ? r * 1000 : r).toISOString();
  if (typeof r === 'string' && !isNaN(Date.parse(r))) return new Date(r).toISOString();
  const s = num(o.resets_in_seconds ?? o.resetsInSeconds);
  if (s != null) return new Date(base + s * 1000).toISOString();
  return null;
}
// Finds any rate-limit-looking object (used_percent / utilization) anywhere in a CLI event.
const LABELS = { 'five hour': '5h', 'seven day': 'week', 'seven day opus': 'week opus', 'seven day sonnet': 'week sonnet', primary: '5h', secondary: 'week' };
function collectLimits(obj, out = [], key = '', depth = 0, base = Date.now()) {
  if (!obj || typeof obj !== 'object' || depth > 7) return out;
  let pct = num(obj.used_percent ?? obj.usedPercent ?? obj.used_percentage ?? obj.usedPercentage);
  if (pct == null && num(obj.utilization) != null) pct = obj.utilization <= 1 ? obj.utilization * 100 : obj.utilization;
  if (pct != null) {
    const label = obj.rateLimitType || obj.rate_limit_type || fmtWindow(num(obj.window_minutes ?? obj.windowMinutes)) || key || 'limit';
    const l = String(label).replace(/_/g, ' ').toLowerCase();
    out.push({ label: LABELS[l] || l, usedPercent: Math.round(pct * 10) / 10, resetsAt: resetTime(obj, base) });
  }
  for (const [k, v] of Object.entries(obj)) if (v && typeof v === 'object') collectLimits(v, out, k, depth + 1, base);
  return out;
}
function dedupeLimits(list) {
  const m = new Map();
  for (const l of list) m.set(l.label, l); // last one wins
  return [...m.values()];
}

// ---------- live activity ----------
// The CLIs report each step as it happens (stream-json / --json). The app reads them live to show what an agent
// is doing now ("running `make`", "browsing github.com", "thinking") and when it last did something.
const baseName = (p) => String(p || '').split(/[\\/]/).pop();
const hostOf = (u) => { try { return new URL(u).host; } catch { return clipTxt(u, 50); } };
const clipTxt = (t, n = 70) => { const x = String(t ?? '').replace(/\s+/g, ' ').trim(); return x.length > n ? x.slice(0, n) + '…' : x; };
function describeTool(name, input) {
  const n = String(name || '').split('__').pop();
  const i = input && typeof input === 'object' ? input : {};
  const cmd = i.command ?? i.cmd;
  if (/^(bash|shell|run_shell_command|exec_command|run_command|command)$/i.test(n) || (cmd && !/^browser_/.test(n))) return { text: `running \`${clipTxt(Array.isArray(cmd) ? cmd.join(' ') : cmd, 80)}\``, tool: true };
  if (/^(read|view_file|read_file|read_many_files)$/i.test(n)) return { text: `reading ${baseName(i.file_path || i.path || i.absolute_path)}`.trim() };
  if (/^(write|edit|multiedit|replace|write_file|create_file|edit_file)$/i.test(n)) return { text: `writing ${baseName(i.file_path || i.path)}`.trim() };
  if (/^(glob|grep|search_file_content|list_directory|ls|find_files)$/i.test(n)) return { text: 'searching files' };
  if (/web_?search|google_search/i.test(n)) return { text: `searching the web${i.query ? `: ${clipTxt(i.query, 50)}` : ''}` };
  if (/web_?fetch/i.test(n)) return { text: `reading ${hostOf(i.url)}` };
  if (n === 'browser_navigate') return { text: `browsing ${hostOf(i.url)}` };
  if (/^browser_(snapshot|take_screenshot)$/.test(n)) return { text: 'reading a web page' };
  if (/^browser_(type|fill_form|press_key)$/.test(n)) return { text: 'typing in a web page' };
  if (/^browser_/.test(n)) return { text: `using the browser (${n.slice(8).replace(/_/g, ' ')})` };
  if (/todo/i.test(n)) return { text: 'planning' };
  if (/^(task|agent)$/i.test(n)) return { text: 'running a sub-agent', tool: true };
  return { text: `using ${n.replace(/_/g, ' ')}` };
}

// ---------- providers ----------
const PROVIDERS = {
  claude: {
    build: ({ model, effort, prompt, dirs = [], tools = [], session }) => ({
      args: ['-p', '--output-format', 'stream-json', '--verbose', ...(session ? ['--resume', session] : []), ...(model ? ['--model', model] : []), ...(effort ? ['--effort', effort] : []),
        ...tools, ...dirs.flatMap((d) => ['--add-dir', d])],
      input: prompt,
    }),
    activity(e) {
      if (e.type === 'system' && e.subtype === 'init') return { text: 'thinking' };
      if (e.type === 'assistant') {
        const c = e.message?.content || [];
        const t = [...c].reverse().find((x) => x.type === 'tool_use');
        if (t) return describeTool(t.name, t.input);
        if (c.some((x) => x.type === 'text')) return { text: 'writing' };
        if (c.some((x) => x.type === 'thinking')) return { text: 'thinking' };
      }
      if (e.type === 'user') return { text: 'thinking' }; // a tool finished
      if (e.type === 'result') return { text: 'finishing' };
      return null;
    },
    parse(stdout) {
      const ev = jsonLines(stdout);
      const res = [...ev].reverse().find((e) => e.type === 'result');
      let text = res?.result;
      if (text == null) {
        const msg = [...ev].reverse().find((e) => e.type === 'assistant' && e.message?.content);
        text = msg ? msg.message.content.filter((c) => c.type === 'text').map((c) => c.text).join('\n') : null;
      }
      const u = res?.usage || {};
      const tokIn = (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);
      return {
        text, error: res?.is_error ? (res.result || res.subtype || 'error') : null,
        usage: { in: tokIn, out: u.output_tokens || 0, requests: res?.num_turns || 1 },
        costUsd: res?.total_cost_usd ?? null,
        limits: dedupeLimits(ev.flatMap((e) => collectLimits(e))),
        sessionId: res?.session_id || ev.find((e) => e.session_id)?.session_id || null,
        events: ev, // read once by runAgentWith, then dropped
      };
    },
  },
  codex: {
    // Codex's read-only sandbox can read any file, so it needs no extra folders; images are attached with -i.
    build: ({ model, effort, prompt, outFile, images = [], tools = [], session, shellDir }) => ({
      // exec's options go before "resume"; images belong to the resume subcommand when resuming
      args: ['exec', ...(session ? [] : images.flatMap((i) => ['-i', i])), ...tools, '--json', '--skip-git-repo-check', ...(shellDir ? ['--sandbox', 'workspace-write', '-C', shellDir, '-c', 'sandbox_workspace_write.network_access=true'] : ['--sandbox', 'read-only']), '--output-last-message', outFile,
        ...(model ? ['-m', model] : []), ...(effort ? ['-c', `model_reasoning_effort=${effort}`] : []),
        ...(session ? ['resume', ...images.flatMap((i) => ['-i', i]), session] : []), '-'],
      input: prompt,
    }),
    activity(e) {
      const it = e.item, t = e.type;
      if (t === 'thread.started' || t === 'turn.started') return { text: 'thinking' };
      if (it && t === 'item.started') {
        if (it.type === 'command_execution') return { text: `running \`${clipTxt(it.command, 80)}\``, tool: true };
        if (it.type === 'mcp_tool_call') return describeTool(it.tool, it.arguments);
        if (it.type === 'web_search') return { text: `searching the web${it.query ? `: ${clipTxt(it.query, 50)}` : ''}` };
        if (it.type === 'file_change') return { text: `writing ${(it.changes || []).map((c) => baseName(c.path)).slice(0, 3).join(', ')}`.trim() };
      }
      if (it && t === 'item.completed') return { text: it.type === 'agent_message' ? 'writing' : 'thinking' };
      if (t === 'turn.completed') return { text: 'finishing' };
      return null;
    },
    parse(stdout, outFile) {
      const ev = jsonLines(stdout);
      let text = null;
      try { text = fs.readFileSync(outFile, 'utf8').trim() || null; } catch {}
      if (!text) {
        for (const e of ev) {
          if (e.type === 'item.completed' && e.item?.type === 'agent_message') text = e.item.text;
          if (e.msg?.type === 'agent_message') text = e.msg.message;
        }
      }
      let usage = { in: 0, out: 0, requests: 1 }, error = null;
      for (const e of ev) {
        if (e.type === 'turn.completed' && e.usage) usage = { in: e.usage.input_tokens || 0, out: e.usage.output_tokens || 0, requests: 1 };
        const tu = e.msg?.info?.total_token_usage;
        if (tu) usage = { in: tu.input_tokens || 0, out: tu.output_tokens || 0, requests: 1 };
        if (e.type === 'error') error = e.message || 'error';
        if (e.type === 'turn.failed') error = e.error?.message || 'turn failed';
        if (e.msg?.type === 'error') error = e.msg.message || 'error';
      }
      const sessionId = ev.find((e) => e.type === 'thread.started' && e.thread_id)?.thread_id || ev.find((e) => e.session_id)?.session_id || null;
      return { text, error: text ? null : error, usage, costUsd: null, limits: dedupeLimits(ev.flatMap((e) => collectLimits(e))), sessionId };
    },
  },
  // Antigravity CLI (agy). agy.exe is spawned directly, so the prompt can go as an argument;
  // for very long prompts or a .cmd launcher, it is streamed on stdin instead.
  gemini: {
    build: ({ model, effort, prompt, exe, dirs = [], tools = [], session }) => {
      const m = [...(session ? ['--conversation', session] : []), ...(model ? ['--model', model] : []), ...(effort ? ['--effort', effort] : []), ...dirs.flatMap((d) => ['--add-dir', d]), ...tools];
      if (!/\.(cmd|bat)$/i.test(exe) && prompt.length < 28000) return { args: ['-p', prompt, '--output-format', 'json', ...m], input: '' };
      return { args: ['--input-format', 'stream-json', '--output-format', 'stream-json', ...m], input: JSON.stringify({ event: 'user', message: { content: prompt } }) + '\n' };
    },
    activity(e) {
      const ev = String(e.event || e.type || '');
      const tool = e.tool_call || e.toolCall || e.tool || e.function_call || e.functionCall || null;
      const name = tool?.name || e.tool_name || e.toolName || (/tool|function/i.test(ev) ? e.name : null);
      if (name) return describeTool(name, tool?.args || tool?.arguments || tool?.input || e.args || e.arguments || e.input || e.parameters);
      if (/result|done|complete/i.test(ev)) return { text: 'finishing' };
      if (/thought|thinking|reason/i.test(ev)) return { text: 'thinking' };
      if (/message|content|text|delta|response/i.test(ev)) return { text: 'writing' };
      return null;
    },
    parse(stdout) {
      const ev = jsonLines(stdout);
      const r = [...ev].reverse().find((e) => e.event === 'result')?.result
        || [...ev].reverse().find((e) => 'response' in e || 'status' in e) || bigJson(stdout);
      if (!r) return { text: stdout.trim() || null, error: null, usage: { in: 0, out: 0, requests: 1 }, limits: [] };
      const u = r.usage || {};
      const err = r.error ? (r.error.message || (typeof r.error === 'string' ? r.error : JSON.stringify(r.error))) : null;
      return {
        sessionId: r.conversation_id || r.conversationId || ev.find((e) => e.conversation_id)?.conversation_id || null,
        text: r.response || null, error: err,
        usage: { in: (u.input_tokens || 0) + (u.cache_read_tokens || 0), out: (u.output_tokens || 0) + (u.thinking_tokens || 0), requests: r.num_turns || 1 },
        costUsd: null, limits: dedupeLimits(ev.flatMap((e) => collectLimits(e))),
      };
    },
  },
};

function mockTurn(prompt) {
  const who = (prompt.match(/You are "([^"]+)"/) || [])[1] || 'Agent';
  const contacts = ((prompt.split('## Your contacts')[1] || '').split('\n## ')[0].match(/^- ([^:]+): (agent|council|output)/gm) || [])
    .map((l) => { const m = l.match(/^- ([^:]+): (\w+)/); return { name: m[1], kind: m[2] }; });
  const senders = [...new Set((prompt.match(/^### (?:Message|Decision) from (.+)$/gm) || []).map((l) => l.replace(/^### (?:Message|Decision) from /, '')))];
  const turn = Number((prompt.match(/## Your turn \((\d+)/) || [])[1] || 1);
  const kickoff = /The company starts now/.test(prompt);
  const outputs = contacts.filter((c) => c.kind === 'output');
  const messages = [];
  if (kickoff) {
    contacts.filter((c) => c.kind !== 'output').forEach((c) => messages.push({ to: c.name, text: `[mock] ${who} here: this is my part of the plan. What do you need from me?` }));
    if (!messages.length) outputs.forEach((o) => messages.push({ to: o.name, text: `[mock] ${who}'s deliverable (first draft).` }));
  } else if (senders.includes('Founder')) {
    messages.push({ to: 'founder', text: `[mock] ${who}: on it, I will take your message into account.` });
  } else if (senders.length && turn <= 2) {
    senders.filter((x) => x !== 'Founder').forEach((x) => { if (contacts.some((c) => c.name === x && c.kind === 'agent')) messages.push({ to: x, text: `[mock] ${who}: noted, here is my answer to ${x}.` }); });
    if (turn === 1) contacts.filter((c) => c.kind === 'council' && !senders.includes(c.name)).forEach((c) => messages.push({ to: c.name, text: `[mock] ${who} asks ${c.name}: which option should we pick?` }));
    outputs.forEach((o) => messages.push({ to: o.name, text: `[mock] ${who}'s deliverable after hearing from ${senders.join(', ')}.` }));
  }
  const status = kickoff && messages.some((m) => contacts.find((c) => c.name === m.to && c.kind !== 'output')) ? 'wait' : 'done';
  return JSON.stringify({ summary: `[mock] turn ${turn}: ${kickoff ? 'kick-off' : senders.length ? 'answered ' + senders.join(', ') : 'continued'}`, work: `[mock work of ${who}, turn ${turn}]`, messages, status });
}
async function runMock(prompt) {
  await new Promise((r) => setTimeout(r, 600 + Math.random() * 1600));
  if (/## Your turn \(/.test(prompt)) return { text: mockTurn(prompt), error: null, usage: { in: Math.round(prompt.length / 4), out: 80, requests: 1 }, costUsd: 0, limits: [] };
  const who = (prompt.match(/You are "([^"]+)"/) || prompt.match(/You chair "([^"]+)"/) || prompt.match(/You are (Member [A-D] \([^)]+\))/) || [])[1] || 'Agent';
  const inputs = (prompt.match(/^### From .+$/gm) || []).map((s) => s.replace('### From ', ''));
  const feedback = (prompt.match(/^### Feedback from .+$/gm) || []).map((s) => s.replace('### Feedback from ', ''));
  const round = (prompt.match(/This is (?:revision )?round (\d+)/) || [])[1];
  const words = prompt.split(/\s+/).length;
  const text = [
    `[mock output from ${who}]`,
    inputs.length ? `I read input from: ${inputs.join(', ')}.` : 'I am first in the chain, working from the mission.',
    ...(round ? [`Round ${round}${feedback.length ? `: revised after feedback from ${feedback.join(', ')}` : ': inputs updated'}.`] : []),
    '',
    '1. Key decision: start small, ship in one week, measure with 3 users.',
    '2. Risk: scope creep. Mitigation: one feature, one metric.',
    '3. Next step for whoever receives this: refine the plan and assign owners.',
  ].join('\n');
  return { text, error: null, usage: { in: Math.round(words * 1.3), out: 60, requests: 1 }, costUsd: 0, limits: [] };
}

// ---------- concurrency per provider ----------
const slots = {};
async function withSlot(provider, fn) {
  const s = (slots[provider] ||= { busy: 0, queue: [] });
  if (s.busy >= cfg.maxParallelPerProvider) await new Promise((r) => s.queue.push(r));
  s.busy++;
  try { return await fn(); }
  finally { s.busy--; const next = s.queue.shift(); next && next(); }
}

// ---------- usage ledger + reported limits ----------
let reported = {};
try { reported = JSON.parse(fs.readFileSync(REPORTED, 'utf8')); } catch {}
function record(provider, r, ms) {
  const row = { t: Date.now(), provider, ok: !r.error, in: r.usage?.in || 0, out: r.usage?.out || 0, requests: r.usage?.requests || 1, ms };
  fs.appendFile(LEDGER, JSON.stringify(row) + '\n', () => {});
  if (r.limits?.length) {
    reported[provider] = { limits: r.limits, at: new Date().toISOString(), source: 'CLI output' };
    fs.writeFile(REPORTED, JSON.stringify(reported, null, 2), () => {});
  }
}
function windowMs(w) {
  const m = /^(\d+)\s*([mhdw])$/.exec(String(w || '5h').trim());
  if (!m) return 5 * 3600e3;
  return Number(m[1]) * { m: 60e3, h: 3600e3, d: 86400e3, w: 604800e3 }[m[2]];
}
function readLedger() {
  try { return jsonLines(fs.readFileSync(LEDGER, 'utf8')); } catch { return []; }
}

// Codex writes rate limits (5h / weekly used_percent) into its session logs.
let codexCache = { at: 0, val: null };
function codexSessionLimits() {
  if (Date.now() - codexCache.at < 20e3) return codexCache.val;
  let val = null;
  try {
    const base = path.join(os.homedir(), '.codex', 'sessions');
    let best = null, seen = 0;
    const walk = (dir, depth) => {
      if (depth > 4 || seen > 4000) return;
      const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => b.name.localeCompare(a.name));
      for (const e of entries) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) { walk(p, depth + 1); if (best && depth >= 1) return; }
        else if (e.name.endsWith('.jsonl')) {
          seen++;
          const st = fs.statSync(p);
          if (!best || st.mtimeMs > best.m) best = { p, m: st.mtimeMs };
        }
      }
    };
    walk(base, 0);
    if (best) {
      const size = fs.statSync(best.p).size, len = Math.min(size, 1 << 20);
      const fd = fs.openSync(best.p, 'r'); const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, size - len); fs.closeSync(fd);
      const lines = buf.toString('utf8').split(/\r?\n/).reverse();
      for (const line of lines) {
        if (!line.includes('rate_limits') && !line.includes('used_percent')) continue;
        try {
          const o = JSON.parse(line);
          const base = Date.parse(o.timestamp) || best.m;
          const limits = dedupeLimits(collectLimits(o, [], '', 0, base));
          if (limits.length) { val = { limits, at: new Date(best.m).toISOString(), source: 'Codex session log' }; break; }
        } catch {}
      }
    }
  } catch {}
  codexCache = { at: Date.now(), val };
  return val;
}

// Claude: plan usage (5h / weekly %) from Anthropic's usage endpoint, using the login Claude Code saved on this PC.
// Read-only, sent only to api.anthropic.com. Turn off with "usageApi": false for claude in config.json.
let claudeCache = { at: 0, val: null };
async function claudeUsage() {
  if (!cfg.providers.claude?.usageApi) return null;
  if (Date.now() - claudeCache.at < 60e3) return claudeCache.val;
  let val = null;
  try {
    let token = process.env.CLAUDE_CODE_OAUTH_TOKEN;
    if (!token) {
      try { token = JSON.parse(fs.readFileSync(path.join(HOME, '.claude', '.credentials.json'), 'utf8')).claudeAiOauth?.accessToken; } catch {}
    }
    if (token) {
      const r = await fetch(process.env.CLAUDE_USAGE_URL || 'https://api.anthropic.com/api/oauth/usage', {
        headers: { Authorization: `Bearer ${token}`, 'anthropic-beta': 'oauth-2025-04-20', 'User-Agent': 'agent-company/0.2' },
        signal: AbortSignal.timeout(8000),
      });
      const at = new Date().toISOString();
      if (r.ok) {
        const j = await r.json(), limits = [];
        for (const [k, w] of Object.entries(j || {})) {
          if (!w || typeof w.utilization !== 'number') continue;
          const label = k === 'five_hour' ? '5h' : k === 'seven_day' ? 'week' : k.replace(/^seven_day_/, 'week ').replace(/_/g, ' ');
          limits.push({ label, usedPercent: Math.round(w.utilization * 10) / 10, resetsAt: w.resets_at ? new Date(w.resets_at).toISOString() : null });
        }
        limits.sort((a, b) => (a.label === '5h' ? -1 : b.label === '5h' ? 1 : a.label === 'week' ? -1 : b.label === 'week' ? 1 : 0));
        val = { limits, at, source: 'Anthropic usage API' };
      } else {
        val = { limits: [], at, source: 'Anthropic usage API', note: r.status === 401 ? 'login expired: run claude once' : `usage API HTTP ${r.status}` };
      }
    }
  } catch (e) { val = { limits: [], at: new Date().toISOString(), source: 'Anthropic usage API', note: 'usage API unreachable' }; }
  claudeCache = { at: Date.now(), val };
  return val;
}

async function quotas() {
  const rows = readLedger(), now = Date.now(), out = {};
  const [claudeApi, agyApi] = await Promise.all([claudeUsage(), agyUsage()]);
  for (const [id, p] of Object.entries(cfg.providers)) {
    const win = p.budget?.window || '5h', since = now - windowMs(win);
    const inWin = rows.filter((r) => r.provider === id && r.t >= since);
    let rep = reported[id] || null;
    if (id === 'codex') {
      const s = codexSessionLimits();
      if (s && (!rep || Date.parse(s.at) > Date.parse(rep.at))) rep = s;
    }
    if (id === 'claude' && claudeApi && (claudeApi.limits.length || !rep)) rep = claudeApi;
    if (id === 'gemini' && agyApi && (agyApi.limits.length || !rep)) rep = agyApi;
    if (rep) {
      // A window whose reset time has passed is back to 0% (any newer usage would have produced a newer report).
      rep = { ...rep, limits: (rep.limits || []).map((l) => (l.resetsAt && Date.parse(l.resetsAt) < now ? { ...l, usedPercent: 0, resetsAt: null, stale: true } : l)) };
    }
    out[id] = {
      label: p.label, window: win,
      runs: inWin.length, tokens: inWin.reduce((a, r) => a + r.in + r.out, 0), requests: inWin.reduce((a, r) => a + (r.requests || 1), 0),
      budget: { runs: p.budget?.runs || 0, tokens: p.budget?.tokens || 0 },
      reported: rep,
    };
  }
  return out;
}

// ---------- CLI detection ----------
function whereAll(cmd) {
  return new Promise((resolve) => {
    if (IS_WIN) execFile('where', [cmd], { windowsHide: true }, (e, so) => resolve(e ? [] : so.split(/\r?\n/).map((x) => x.trim()).filter(Boolean)));
    else execFile('sh', ['-c', `command -v ${JSON.stringify(cmd)}`], (e, so) => resolve(e ? [] : [so.trim()]));
  });
}
function subdirs(base, pred = () => true) {
  try { return fs.readdirSync(base, { withFileTypes: true }).filter((d) => d.isDirectory() && pred(d.name)).map((d) => path.join(base, d.name)).sort().reverse(); }
  catch { return []; }
}
// Usual install places on Windows, for CLIs that are installed but not on PATH.
function knownLocations(id) {
  if (!IS_WIN) return [];
  const c = [];
  const extDirs = ['.vscode', '.windsurf', '.cursor', '.antigravity'].map((d) => path.join(HOME, d, 'extensions'));
  if (id === 'claude') c.push(path.join(HOME, '.local', 'bin', 'claude.exe'), path.join(ROAMING, 'npm', 'claude.cmd'));
  if (id === 'codex') {
    if (process.env.CODEX_CLI_PATH) c.push(process.env.CODEX_CLI_PATH);
    c.push(path.join(ROAMING, 'npm', 'codex.cmd'));
    for (const e of extDirs) for (const d of subdirs(e, (n) => n.startsWith('openai.chatgpt-'))) for (const b of subdirs(path.join(d, 'bin'))) c.push(path.join(b, 'codex.exe'));
    for (const d of subdirs(path.join(LOCAL, 'Programs'), (n) => /codex/i.test(n))) c.push(path.join(d, 'resources', 'bin', 'codex.exe'), path.join(d, 'resources', 'codex.exe'));
  }
  if (id === 'gemini') {
    c.push(path.join(HOME, '.local', 'bin', 'agy.exe'), path.join(LOCAL, 'antigravity-cli', 'bin', 'agy.exe'), path.join(LOCAL, 'agy', 'agy.exe'), path.join(HOME, '.antigravity', 'bin', 'agy.exe'));
    for (const d of subdirs(path.join(LOCAL, 'Programs'), (n) => /antigravity|agy/i.test(n))) {
      c.push(path.join(d, 'agy.exe'), path.join(d, 'bin', 'agy.exe'), path.join(d, 'resources', 'bin', 'agy.exe'), path.join(d, 'resources', 'bin', 'agy.cmd'));
    }
    c.push(path.join(ROAMING, 'npm', 'agy.cmd'));
  }
  return c;
}
const resolved = {};
async function resolveCommand(id) {
  const cmd = cfg.providers[id]?.command;
  if (!cmd) return null;
  if (path.isAbsolute(cmd)) return fs.existsSync(cmd) ? cmd : null;
  const found = await whereAll(cmd);
  if (IS_WIN) {
    // `where` also lists extension-less shell scripts that Windows can't run: keep .exe/.cmd/.bat.
    const pick = ['.exe', '.cmd', '.bat'].map((e) => found.find((f) => f.toLowerCase().endsWith(e))).find(Boolean);
    if (pick) return pick;
  } else if (found[0]) return found[0];
  return knownLocations(id).find((c) => { try { return fs.statSync(c).isFile(); } catch { return false; } }) || null;
}
async function health() {
  const out = {};
  for (const [id, p] of Object.entries(cfg.providers)) {
    if (id === 'mock') { out[id] = { label: p.label, found: true, path: 'built-in' }; continue; }
    resolved[id] = await resolveCommand(id);
    out[id] = { label: p.label, found: !!resolved[id], path: resolved[id], hint: resolved[id] ? null : INSTALL_HINT[id] };
  }
  return out;
}

// ---------- agent browsers ----------
// "Own browser": each agent box gets its own Chrome/Edge profile (data/browsers/<box>), driven through
// Playwright MCP. The profile keeps logins between runs. The app watches it over the DevTools protocol
// so you can see it live and click or type in it (to log in) from the browser panel.
const BROWSERS = path.join(DATA, 'browsers');
const TOOLS = path.join(DATA, 'tools');
fs.mkdirSync(BROWSERS, { recursive: true });
const IS_ROOT = typeof process.getuid === 'function' && process.getuid() === 0;
const safeId = (id) => String(id).replace(/[^\w.-]/g, '_').slice(0, 80);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function findChrome() {
  if (cfg.browserPath && fs.existsSync(cfg.browserPath)) return cfg.browserPath;
  const PF = process.env.PROGRAMFILES || 'C:\\Program Files', PF86 = process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)';
  const c = IS_WIN ? [
    path.join(PF, 'Google', 'Chrome', 'Application', 'chrome.exe'), path.join(PF86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(LOCAL, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(PF86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'), path.join(PF, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
  ] : process.platform === 'darwin'
    ? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge']
    : ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/microsoft-edge'];
  return c.find((x) => fs.existsSync(x)) || null;
}
function freePort() {
  return new Promise((res, rej) => { const srv = net.createServer(); srv.on('error', rej); srv.listen(0, '127.0.0.1', () => { const p = srv.address().port; srv.close(() => res(p)); }); });
}
async function portAlive(port) {
  if (!port) return false;
  try { return (await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(800) })).ok; } catch { return false; }
}
function profileDir(id) {
  const legacy = path.join('browsers', safeId(id));
  if (keptInLegacy.has(legacy) && fs.existsSync(path.join(LEGACY_DATA, legacy))) return path.join(LEGACY_DATA, legacy);
  const d = path.join(BROWSERS, safeId(id)); fs.mkdirSync(d, { recursive: true }); return d;
}
const agentBrowsers = new Map(); // box id -> { port, mode: 'manual'|'agent', proc, headless, label, activeRuns, closing, seen }
const returning = new Map(); // box id -> promise, while a window closed by hand goes back to the background
const cameBack = new Map(); // box id -> when that last happened (the panel says so for a moment)
async function livePort(id) {
  const b = agentBrowsers.get(id);
  if (b && await portAlive(b.port)) return b.port;
  // a browser left open by an earlier session still holds the profile: reuse it
  try {
    const p = Number(fs.readFileSync(path.join(profileDir(id), 'DevToolsActivePort'), 'utf8').split(/\r?\n/)[0]);
    if (p && await portAlive(p)) { agentBrowsers.set(id, { activeRuns: 0, ...(b || {}), port: p, mode: b?.mode || 'manual', headless: b?.headless ?? true }); return p; }
  } catch {}
  return null;
}
async function launchBrowser(id, { headless = true, label = '', urls = [], port = 0 } = {}) {
  const exe = findChrome();
  if (!exe) throw new Error('No Chrome or Edge found. Set "browserPath" in config.json.');
  port = port || await freePort();
  const args = [`--remote-debugging-port=${port}`, `--user-data-dir=${profileDir(id)}`, '--no-first-run', '--no-default-browser-check',
    '--window-size=1280,860', ...(headless ? ['--headless=new'] : [`--window-name=${label ? `${label}'s browser` : 'Agent browser'} (My agent company)`]),
    ...(IS_ROOT ? ['--no-sandbox'] : []), ...(urls.length ? urls : ['about:blank'])];
  const proc = spawn(exe, args, { stdio: 'ignore', windowsHide: headless });
  for (let i = 0; i < 60 && !(await portAlive(port)); i++) await sleep(150);
  if (!(await portAlive(port))) { killTree(proc); throw new Error('The browser did not start. Is this agent\'s browser already open in a window?'); }
  const b = { port, mode: 'manual', proc, headless, label, activeRuns: 0 };
  agentBrowsers.set(id, b);
  proc.on('exit', () => {
    if (agentBrowsers.get(id) !== b) return;
    agentBrowsers.delete(id);
    if (!b.headless && !b.closing) backToBackground(id, b); // a window, and the app did not close it: someone closed it by hand
  });
  return b;
}

// ---------- a window on the desktop ("Open in a window") ----------
// That window is the agent's browser, and people close a window when they are done with it. So closing it is
// harmless: while a window is open the app keeps a note of its pages, and when the window goes away without the
// app having asked, the browser goes back to the background with the same pages. It comes back on the same
// DevTools port, so an agent in the middle of a turn finds its browser again.
const keepUrl = (u) => !!u && u !== 'about:blank' && !/^(chrome|chrome-error|chrome-extension|devtools|edge):/.test(u) && u.length < 2000;
function notePages(b, pages) {
  b.noPages = 0; b.silent = 0;
  b.seen = [{ at: Date.now(), urls: pages.map((t) => t.url).filter(keepUrl).slice(0, 8) }, ...(b.seen || [])].slice(0, 5);
}
// a closing window drops its tabs one after the other, so the very last note can be short: the fullest recent one counts
function pagesToReopen(b) {
  const notes = b.seen || [], recent = notes.filter((n) => Date.now() - n.at < 8000);
  return (recent.length ? recent.reduce((best, n) => (n.urls.length > best.urls.length ? n : best)) : notes[0])?.urls || [];
}
function backToBackground(id, b, stillRunning = false) {
  if (quitting || returning.has(id)) return;
  const urls = pagesToReopen(b), name = b.label || id;
  const job = (async () => {
    if (stillRunning) await shutBrowser(id); // macOS: Chrome keeps running when its last window is closed
    else if (await portAlive(b.port)) { // the process that ended was only a launcher: the browser still answers, the watch below follows it
      if (!agentBrowsers.has(id)) agentBrowsers.set(id, b);
      return;
    }
    await sleep(500); // Chrome wrote its logins as it closed: give it a moment to let go of the profile
    if (quitting) return;
    let nb;
    try { nb = await launchBrowser(id, { headless: true, label: b.label, port: b.port }); }
    catch { await sleep(1000); nb = await launchBrowser(id, { headless: true, label: b.label }); } // port taken meanwhile: another one
    nb.mode = 'agent'; nb.lastUsed = Date.now(); // like any background browser, it closes after a while without use
    nb.activeRuns = b.activeRuns || 0; b.next = nb; // an agent that was using the window keeps the browser
    if (quitting) { await shutBrowser(id); return; }
    const n = await openPages(nb.port, urls);
    cameBack.set(id, Date.now());
    console.log(`  ${name}: its browser window was closed, so the browser is back in the background${n ? ` with its ${n === 1 ? 'page' : `${n} pages`}` : ''}.`);
  })().catch((e) => console.log(`  ${name}: its browser window was closed and the browser could not go back to the background (${e.message}). It reopens at the agent's next turn.`))
    .finally(() => returning.delete(id));
  returning.set(id, job);
}
// while a window is open: note its pages, and notice the cases where no process ending tells us it was closed
const procRuns = (b) => !!b.proc && b.proc.exitCode === null && b.proc.signalCode === null; // its process is there to tell us
setInterval(async () => {
  for (const [id, b] of agentBrowsers) {
    if (b.headless || b.closing || returning.has(id)) continue;
    let pages = null;
    try {
      pages = (await (await fetch(`http://127.0.0.1:${b.port}/json/list`, { signal: AbortSignal.timeout(1000) })).json())
        .filter((t) => t.type === 'page' && !String(t.url).startsWith('devtools://'));
    } catch {}
    if (agentBrowsers.get(id) !== b || b.closing || returning.has(id)) continue; // it changed while we were asking
    if (pages?.length) notePages(b, pages);
    else if (pages) { if ((b.noPages = (b.noPages || 0) + 1) >= 2) backToBackground(id, b, true); } // it answers, but no window is left
    else if (!procRuns(b) && (b.silent = (b.silent || 0) + 1) >= 2) { agentBrowsers.delete(id); backToBackground(id, b); } // started through a launcher: only its silence tells
  }
}, 1500).unref();
// opens pages in a running browser: the first in its blank tab, the others in new tabs
async function openPages(port, urls) {
  let n = 0;
  for (const [i, url] of urls.entries()) {
    try {
      if (i === 0) {
        const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
        const blank = list.find((t) => t.type === 'page');
        if (blank && (await cdpCall(blank.webSocketDebuggerUrl, 'Page.navigate', { url }))) { n++; continue; }
      }
      const r = await fetch(`http://127.0.0.1:${port}/json/new?${encodeURI(url)}`, { method: 'PUT' });
      if (r.ok) n++;
    } catch {}
  }
  return n;
}
function cdpCall(wsUrl, method, params = {}) {
  return new Promise((resolve) => {
    let ws; try { ws = new WebSocket(wsUrl); } catch { return resolve(null); }
    const t = setTimeout(() => { try { ws.close(); } catch {} resolve(null); }, 3000);
    ws.onopen = () => ws.send(JSON.stringify({ id: 1, method, params }));
    ws.onmessage = (ev) => { clearTimeout(t); try { ws.close(); } catch {} resolve(JSON.parse(ev.data)); };
    ws.onerror = () => { clearTimeout(t); resolve(null); };
  });
}
// Closing Chrome properly matters: it writes new cookies (logins) to disk only every ~30 s, or when it closes.
// A forced kill can lose a login made just before. So browsers are always asked to close first.
async function closeBrowser(id) {
  await returning.get(id); // a window closed by hand is going back to the background: let that finish, then close it
  return shutBrowser(id);
}
async function shutBrowser(id) {
  const port = await livePort(id), b = agentBrowsers.get(id);
  if (b) b.closing = true; // closed by the app: not a window closed by hand
  if (port && typeof WebSocket === 'function') {
    try { const v = await (await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1500) })).json(); await cdpCall(v.webSocketDebuggerUrl, 'Browser.close'); } catch {}
    for (let i = 0; i < 25 && await portAlive(port); i++) await sleep(150); // up to ~4 s to write its files
    for (let i = 0; i < 30 && b?.proc && b.proc.exitCode === null && b.proc.signalCode === null; i++) await sleep(150); // and for the process to end
  }
  if (b?.proc) killTree(b.proc);
  agentBrowsers.delete(id);
}
async function browserStatus(ids) {
  const out = {};
  for (const id of ids) {
    const port = await livePort(id), b = agentBrowsers.get(id);
    out[id] = { alive: !!port, headless: b?.headless ?? true, active: (b?.activeRuns || 0) > 0, mode: b?.mode || null, starting: !port && (b?.activeRuns || 0) > 0,
      restoring: returning.has(id), restored: Date.now() - (cameBack.get(id) || 0) < 20000 };
  }
  return out;
}

// Playwright MCP is installed once into data/tools (no browser download: it drives your Chrome/Edge).
let mcpInstall = null;
function mcpEntry() {
  try {
    const dir = path.join(TOOLS, 'node_modules', '@playwright', 'mcp');
    const pj = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    const bin = typeof pj.bin === 'string' ? pj.bin : Object.values(pj.bin || {})[0] || 'cli.js';
    const f = path.join(dir, bin);
    return fs.existsSync(f) ? f : null;
  } catch { return null; }
}
async function ensurePlaywrightMcp() {
  const e = mcpEntry();
  if (e) return e;
  mcpInstall ||= (async () => {
    console.log('  Installing the browser tool (@playwright/mcp) into data/tools, once…');
    fs.mkdirSync(TOOLS, { recursive: true });
    if (!fs.existsSync(path.join(TOOLS, 'package.json'))) fs.writeFileSync(path.join(TOOLS, 'package.json'), '{"name":"agent-company-tools","private":true}\n');
    process.env.PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD = '1';
    const r = await runProcess(IS_WIN ? 'npm.cmd' : 'npm', ['install', '@playwright/mcp@latest', '--no-audit', '--no-fund'], { cwd: TOOLS, timeoutMs: 300000 });
    if (!mcpEntry()) throw new Error(`Could not install @playwright/mcp: ${(r.stderr || r.stdout).trim().split(/\r?\n/).slice(-4).join(' ')}`);
    console.log('  Browser tool installed.');
  })().finally(() => { mcpInstall = null; });
  await mcpInstall;
  return mcpEntry();
}
// Prepares the MCP server definition for one agent run.
async function prepareBrowser(id, label) {
  const entry = await ensurePlaywrightMcp();
  await returning.get(id); // its window was just closed by hand: wait until the browser is back in the background
  const port = await livePort(id);
  let config, b;
  if (port) { // the browser is already open (you are watching or logging in): the agent joins it
    b = agentBrowsers.get(id);
    config = { browser: { browserName: 'chromium', cdpEndpoint: `http://127.0.0.1:${port}` } };
  } else { // the app opens the agent's browser (its own profile) and keeps it open between turns, so you can watch it
    if (!findChrome()) throw new Error('No Chrome or Edge found for the agent\'s browser. Set "browserPath" in config.json, or set this box\'s Browser to Off.');
    b = await launchBrowser(id, { headless: true, label });
    b.mode = 'agent';
    config = { browser: { browserName: 'chromium', cdpEndpoint: `http://127.0.0.1:${b.port}` } };
  }
  // Uploads: by default Playwright MCP only accepts files inside the agent's working folder. Its docs call that
  // check a convenience guardrail, not a security boundary; agents are told which files they may upload.
  config.allowUnrestrictedFileAccess = true;
  b.activeRuns = (b.activeRuns || 0) + 1;
  b.label = label || b.label;
  const cfgFile = path.join(BROWSERS, `${safeId(id)}.playwright.json`);
  fs.writeFileSync(cfgFile, JSON.stringify(config, null, 1));
  return {
    server: { command: process.execPath, args: [entry, '--config', cfgFile] },
    release: () => {
      let x = b; while (x.next) x = x.next; // its window was closed during the run: the count lives on the browser that replaced it
      x.activeRuns = Math.max(0, (x.activeRuns || 0) - 1); x.lastUsed = Date.now();
    },
  };
}

// An agent's browser closes (properly) after a while without use, unless you are watching it
setInterval(async () => {
  const idleMs = (Number(cfg.browserIdleMinutes) || 30) * 60000;
  for (const [id, b] of agentBrowsers) {
    if (b.mode !== 'agent' || b.activeRuns > 0 || Date.now() - (b.lastUsed || 0) < idleMs) continue;
    if ([...views.values()].some((v) => v.id === id && v.clients.size)) continue;
    closeBrowser(id).catch(() => {});
  }
}, 60000).unref();

// ---------- live view (DevTools screencast) ----------
const views = new Map();
async function pageTargets(id) {
  const port = await livePort(id);
  if (!port) return { port: null, pages: [] };
  const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json().catch(() => []);
  return { port, pages: list.filter((t) => t.type === 'page' && !String(t.url).startsWith('devtools://')) };
}
async function viewSession(id, targetId) {
  if (typeof WebSocket !== 'function') throw new Error(`The live view needs Node.js 22 or newer (you have ${process.version}). Use "Open in a window" instead.`);
  const { pages } = await pageTargets(id);
  const t = pages.find((p) => p.id === targetId) || pages.find((p) => p.url !== 'about:blank') || pages[0];
  if (!t) throw new Error('The browser is not open');
  const key = `${id}|${t.id}`;
  if (views.has(key)) return views.get(key);
  const v = { key, id, target: t.id, ws: new WebSocket(t.webSocketDebuggerUrl), seq: 0, pending: new Map(), clients: new Set(), meta: null, last: null };
  views.set(key, v);
  v.send = (method, params = {}) => new Promise((res) => {
    const n = ++v.seq; v.pending.set(n, res);
    try { v.ws.send(JSON.stringify({ id: n, method, params })); } catch { v.pending.delete(n); return res({ error: 'closed' }); }
    setTimeout(() => { if (v.pending.has(n)) { v.pending.delete(n); res({ error: 'timeout' }); } }, 8000);
  });
  await new Promise((res, rej) => { v.ws.onopen = res; v.ws.onerror = () => rej(new Error('Could not connect to the browser')); }).catch((e) => { views.delete(key); throw e; });
  v.ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && v.pending.has(m.id)) { v.pending.get(m.id)(m); v.pending.delete(m.id); return; }
    if (m.method === 'Page.screencastFrame') {
      v.meta = m.params.metadata;
      v.last = `data: ${JSON.stringify({ img: m.params.data, w: v.meta.deviceWidth, h: v.meta.deviceHeight })}\n\n`;
      v.clients.forEach((r) => r.write(v.last));
      v.send('Page.screencastFrameAck', { sessionId: m.params.sessionId });
    }
  };
  v.ws.onclose = () => { views.delete(key); v.clients.forEach((r) => { try { r.write('event: closed\ndata: {}\n\n'); r.end(); } catch {} }); };
  await v.send('Page.enable');
  await v.send('Page.startScreencast', { format: 'jpeg', quality: 70, maxWidth: 1600, maxHeight: 1200, everyNthFrame: 1 });
  return v;
}
const KEYS = {
  Enter: [13, 'Enter'], Backspace: [8, 'Backspace'], Tab: [9, 'Tab'], Escape: [27, 'Escape'], Delete: [46, 'Delete'],
  ArrowLeft: [37, 'ArrowLeft'], ArrowUp: [38, 'ArrowUp'], ArrowRight: [39, 'ArrowRight'], ArrowDown: [40, 'ArrowDown'],
  Home: [36, 'Home'], End: [35, 'End'], PageUp: [33, 'PageUp'], PageDown: [34, 'PageDown'],
  a: [65, 'KeyA', 'selectAll'], c: [67, 'KeyC', 'copy'], x: [88, 'KeyX', 'cut'], z: [90, 'KeyZ', 'undo'],
};
async function browserInput(b) {
  const v = await viewSession(b.id, b.target);
  const W = v.meta?.deviceWidth || 1280, H = v.meta?.deviceHeight || 860;
  const x = Math.round((Number(b.x) || 0) * W), y = Math.round((Number(b.y) || 0) * H);
  const mouse = (type, extra = {}) => v.send('Input.dispatchMouseEvent', { type, x, y, ...extra });
  switch (b.type) {
    case 'click':
      await mouse('mouseMoved');
      await mouse('mousePressed', { button: 'left', clickCount: b.count || 1 });
      await mouse('mouseReleased', { button: 'left', clickCount: b.count || 1 });
      break;
    case 'wheel': await mouse('mouseWheel', { deltaX: Number(b.dx) || 0, deltaY: Number(b.dy) || 0 }); break;
    case 'text': await v.send('Input.insertText', { text: String(b.text || '') }); break;
    case 'key': {
      const k = KEYS[b.key];
      if (!k) break;
      const modifiers = (b.alt ? 1 : 0) | (b.ctrl ? 2 : 0) | (b.meta ? 4 : 0) | (b.shift ? 8 : 0);
      const base = { key: b.key, code: k[1], windowsVirtualKeyCode: k[0], nativeVirtualKeyCode: k[0], modifiers };
      await v.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...base, ...(k[2] && modifiers & 6 ? { commands: [k[2]] } : {}) });
      if (b.key === 'Enter') await v.send('Input.dispatchKeyEvent', { type: 'char', text: '\r', unmodifiedText: '\r', key: 'Enter', modifiers });
      await v.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
      break;
    }
    case 'navigate': {
      let u = String(b.url || '').trim();
      if (!u) break;
      if (!/^[a-z][\w+.-]*:/i.test(u)) u = /\s/.test(u) || !/\./.test(u) ? `https://www.google.com/search?q=${encodeURIComponent(u)}` : `https://${u}`;
      await v.send('Page.navigate', { url: u });
      break;
    }
    case 'back': case 'forward': {
      const h = (await v.send('Page.getNavigationHistory')).result;
      const e = h?.entries?.[h.currentIndex + (b.type === 'back' ? -1 : 1)];
      if (e) await v.send('Page.navigateToHistoryEntry', { entryId: e.id });
      break;
    }
    case 'reload': await v.send('Page.reload'); break;
    default: break;
  }
}
async function stopAllBrowsers() {
  await Promise.all([...returning.values()]); // (a browser on its way back to the background closes itself when quitting)
  await Promise.all([...agentBrowsers.keys()].map((id) => closeBrowser(id).catch(() => {})));
}
// Quitting (Ctrl+C, or closing the window): the browsers close properly so their logins are saved, then the
// company's state is saved, turns in progress included, and it carries on at the next start.
let quitting = false;
const shutdown = async () => {
  if (quitting) return; quitting = true;
  for (const c of companies.values()) { try { c.rt.freeze(); } catch {} }
  await Promise.race([stopAllBrowsers(), sleep(6000)]);
  for (const c of companies.values()) { try { c.rt.shutdown(); } catch {} }
  setTimeout(() => process.exit(0), 200);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.on('SIGHUP', shutdown); // Windows: the console window is closed (Windows ends the process ~10 s later)
process.on('SIGBREAK', shutdown); // Windows: Ctrl+Break

// ---------- shell access ----------
// A box can allow shell commands and file writes in ONE folder of the workspace (data/workspace/<folder>).
// Claude: only the listed commands (Bash(<cmd>:*)) plus file tools. Codex: its workspace-write sandbox (writes only in
// that folder, network on; it has no per-command list). Gemini: agy skips its permission checks, so it is opt-in in config.json.
function normalizeWorkspaceFolder(folder) {
  const parts = String(folder || '').replace(/\\/g, '/').replace(/^\/*workspace\//i, '')
    .split('/').map((x) => x.trim()).filter((x) => x && x !== '.' && x !== '..').map(safeId);
  return parts.length ? parts.join('/') : null;
}
function workspaceDir(folder) {
  const rel = normalizeWorkspaceFolder(folder);
  if (!rel) return null;
  const dir = path.join(WORK, ...rel.split('/'));
  if (!dir.startsWith(WORK + path.sep)) return null;
  return { rel, dir };
}
function shellAccess(shell) {
  if (!shell || !shell.folder) return null;
  const w = workspaceDir(shell.folder);
  if (!w) return null;
  fs.mkdirSync(w.dir, { recursive: true });
  const commands = [...new Set(String(shell.commands || '').split(/[\s,]+/).map((c) => c.trim()).filter((c) => /^[\w.+-]+$/.test(c)))].slice(0, 40);
  return { dir: w.dir, commands }; // no commands listed: every command except SHELL_BLOCKED
}
// Destructive commands refused to Claude boxes (Claude Code's deny rules win over its allow rules).
// A guardrail, not a wall: a script or another program can still delete files. Codex and agy only get told.
const SHELL_BLOCKED = ['rm', 'rmdir', 'del', 'erase', 'rd', 'Remove-Item', 'ri', 'format', 'mkfs', 'dd', 'diskpart', 'shutdown', 'reboot', 'poweroff', 'halt',
  'sudo', 'su', 'runas', 'reg', 'bcdedit', 'vssadmin', 'cipher', 'takeown', 'icacls', 'chown', 'shred', 'wipe',
  'git push --force', 'git push -f', 'git clean', 'git reset --hard', 'wsl --unregister', 'wsl --shutdown'];

// ---------- run one agent call ----------
async function runAgent({ provider, model, effort, prompt, dirs, images, browser, session, shell, timeoutMs, onActivity }, setChild) {
  const p = cfg.providers[provider];
  if (!p) return { error: `Unknown provider ${provider}` };
  if (provider === 'mock') return runMock(prompt);
  const exe = resolved[provider] || (resolved[provider] = await resolveCommand(provider));
  if (!exe) return { error: `${p.label} CLI not found. ${INSTALL_HINT[provider] || ''}`, notRun: true };
  try { return await runAgentWith(p, impl0(provider), exe, { provider, model, effort, prompt, dirs, images, browser, session, shell, timeoutMs, onActivity }, setChild); }
  catch (e) { return { error: e.message, notRun: true }; }
}
const impl0 = (provider) => PROVIDERS[provider];
async function runAgentWith(p, impl, exe, { provider, model, effort, prompt, dirs, images, browser, session, shell, timeoutMs, onActivity }, setChild) {
  // live activity: the current step, when it began, when the CLI last said anything, and whether it is an outside command
  const act = { step: 'starting', stepAt: Date.now(), lastAt: Date.now(), tool: false };
  let lineBuf = '', lastEmit = 0, emitTimer = null;
  const emitAct = () => {
    if (!onActivity) return;
    const wait = 1000 - (Date.now() - lastEmit);
    if (wait > 0) { if (!emitTimer) emitTimer = setTimeout(() => { emitTimer = null; emitAct(); }, wait); return; }
    lastEmit = Date.now();
    try { onActivity({ ...act }); } catch {}
  };
  const onStdout = (d) => {
    act.lastAt = Date.now();
    lineBuf += d;
    let k;
    while ((k = lineBuf.indexOf('\n')) >= 0) {
      const line = lineBuf.slice(0, k).trim(); lineBuf = lineBuf.slice(k + 1);
      if (!line.startsWith('{') || !impl.activity) continue;
      let a = null;
      try { a = impl.activity(JSON.parse(line)); } catch {}
      if (a?.text && (a.text !== act.step || !!a.tool !== act.tool)) { act.step = a.text; act.stepAt = Date.now(); act.tool = !!a.tool; }
    }
    if (lineBuf.length > 4e6) lineBuf = '';
    emitAct();
  };
  const onStderr = () => { act.lastAt = Date.now(); emitAct(); };
  const outFile = path.join(os.tmpdir(), `agentco-${Date.now()}-${Math.random().toString(36).slice(2)}.txt`);
  const okPath = (x) => typeof x === 'string' && path.isAbsolute(x) && fs.existsSync(x);
  // web browser for this box
  let tools = [], cwd = WORK, release = null;
  const allowed = []; // Claude: tools it may use without asking
  // shell and file writes, only in one folder of the workspace, when the box allows it
  const sh = shellAccess(shell);
  if (sh) {
    if (provider === 'claude') {
      allowed.push('Read', 'Glob', 'Grep', 'Edit', 'Write', 'MultiEdit', ...(sh.commands.length ? sh.commands.map((c) => `Bash(${c}:*)`) : ['Bash']));
      tools.push('--disallowedTools', SHELL_BLOCKED.map((c) => `Bash(${c}:*)`).join(','));
    }
    else if (provider === 'gemini' && !p.shellSkipPermissions) return { error: 'Shell access for Gemini boxes needs "shellSkipPermissions": true under gemini in config.json (agy has no per-command allow list).', notRun: true };
  }
  if (browser?.mode === 'own' && browser.box) {
    const prep = await prepareBrowser(String(browser.box), browser.label);
    release = prep.release;
    const srv = prep.server, id = safeId(browser.box);
    if (provider === 'claude') {
      const f = path.join(BROWSERS, `${id}.claude-mcp.json`);
      fs.writeFileSync(f, JSON.stringify({ mcpServers: { browser: srv } }, null, 1));
      tools = ['--mcp-config', f]; allowed.push('mcp__browser');
    } else if (provider === 'codex') {
      const lit = (x) => `'${String(x).replace(/'/g, '')}'`; // TOML literal strings: no escaping needed for Windows paths
      tools = ['-c', `mcp_servers.agentco_browser.command=${lit(srv.command)}`, '-c', `mcp_servers.agentco_browser.args=[${srv.args.map(lit).join(',')}]`,
        '-c', 'mcp_servers.agentco_browser.startup_timeout_sec=60'];
    } else if (provider === 'gemini') { // agy reads MCP servers from the workspace's .agents/mcp_config.json
      cwd = path.join(WORK, `agy-${id}`);
      fs.mkdirSync(path.join(cwd, '.agents'), { recursive: true });
      fs.writeFileSync(path.join(cwd, '.agents', 'mcp_config.json'), JSON.stringify({ mcpServers: { browser: srv } }, null, 1));
      if (p.browserSkipPermissions) tools = ['--dangerously-skip-permissions'];
    }
  }
  if (sh) {
    if (provider === 'claude') cwd = sh.dir;
    else if (provider === 'gemini') { if (!tools.includes('--dangerously-skip-permissions')) tools.push('--dangerously-skip-permissions'); } // keeps its own folder (its browser config lives there); the shell folder comes with --add-dir
    else cwd = sh.dir; // codex: -C and the workspace-write sandbox (see its build)
  }
  if (allowed.length) tools.push('--allowedTools', allowed.join(','));
  const { args, input } = impl.build({
    model: model || p.defaultModel || '', effort: effort || p.defaultEffort || '', prompt, outFile, exe,
    dirs: [...new Set([...(dirs || []).filter(okPath), ...(sh && provider !== 'codex' ? [sh.dir] : [])])].slice(0, 11), shellDir: sh?.dir || '', images: [...new Set((images || []).filter(okPath))].slice(0, 6), tools,
    session: session ? String(session).replace(/[^\w.:-]/g, '') : '',
  });
  let r;
  try { r = await runProcess(exe, [...args, ...(p.extraArgs || [])], { input, onSpawn: setChild, cwd, timeoutMs, onStdout, onStderr }); }
  finally { release?.(); clearTimeout(emitTimer); }
  const parsed = impl.parse(r.stdout, outFile);
  fs.unlink(outFile, () => {});
  if (!parsed.text && !parsed.error) {
    const tail = (r.stderr || r.stdout || '').trim().split(/\r?\n/).slice(-12).join('\n');
    parsed.error = r.code === 0
      ? `Empty answer${tail ? ':\n' + tail : ''}${provider === 'gemini' ? '\n(If agy prints nothing outside a terminal, update it: agy update)' : ''}`
      : `Exit code ${r.code}${tail ? ':\n' + tail : ''}`;
  }
  if (provider === 'claude' && /credit balance/i.test(parsed.error || '')) {
    parsed.error += '. The Claude CLI is charging an API account, not your subscription. In a terminal, run `claude`, then /status to see which key or login it uses, and /login to sign in with your subscription.';
  }
  parsed.stderrTail = (r.stderr || '').trim().split(/\r?\n/).slice(-8).join('\n');
  delete parsed.events;
  return parsed;
}


// ---------- models & effort ----------
// Built-in lists, used when a CLI can't list its models. Override per provider in config.json: "models": [...], "efforts": [...].
const CURATED = {
  claude: { efforts: ['low', 'medium', 'high', 'xhigh', 'max'], models: [
    { id: 'opus', label: 'Opus (latest)' }, { id: 'sonnet', label: 'Sonnet (latest)' }, { id: 'haiku', label: 'Haiku (latest)' },
    { id: 'claude-opus-5-5' }, { id: 'claude-sonnet-5-5' }, { id: 'claude-haiku-5-5' }, { id: 'claude-fable-5-2' },
  ] },
  codex: { efforts: ['minimal', 'low', 'medium', 'high', 'xhigh'], models: [{ id: 'gpt-5.5' }, { id: 'gpt-5.4' }, { id: 'gpt-5.4-mini' }] },
  gemini: { efforts: ['low', 'medium', 'high', 'xhigh', 'max'], models: [] },
  mock: { efforts: [], models: [] },
};
const SLUG = /^[a-z][a-z0-9]*(?:[.\-_:][a-z0-9]+)+$/i;
const effortName = (e) => (typeof e === 'string' ? e : e && (e.reasoningEffort || e.effort || e.value || e.name || e.id)) || null;
function parseModelList(text) {
  const out = new Map();
  const add = (id, label, efforts) => { if (id && SLUG.test(id) && !/^https?:/.test(id) && !out.has(id)) out.set(id, { id, label: label || id, efforts: (efforts || []).map(effortName).filter(Boolean) }); };
  const json = bigJson(text) || (jsonLines(text).length ? jsonLines(text) : null);
  if (json && typeof json === 'object') {
    const walk = (o, d) => {
      if (!o || typeof o !== 'object' || d > 6) return;
      if (Array.isArray(o)) { o.forEach((x) => (typeof x === 'string' ? add(x) : walk(x, d + 1))); return; }
      const id = [o.slug, o.model, o.id, o.name].find((v) => typeof v === 'string' && SLUG.test(v));
      if (id) add(id, o.displayName || o.display_name || o.label || (o.name !== id ? o.name : null), o.efforts || o.supportedEfforts || o.supported_efforts || o.effortLevels || o.effort_levels);
      Object.values(o).forEach((v) => walk(v, d + 1));
    };
    walk(json, 0);
  } else {
    for (const line of String(text).split(/\r?\n/)) {
      const m = line.match(/\b[a-z][a-z0-9]*(?:[.\-][a-z0-9]+)+\b/i);
      if (m && !/^(usage|error|warning)/i.test(line.trim())) add(m[0]);
    }
  }
  return [...out.values()].slice(0, 60);
}
// Codex lists the models of your account through its app-server (JSON-RPC over stdio).
function codexModelList(exe) {
  return new Promise((resolve) => {
    let child, buf = '', done = false;
    try {
      child = IS_WIN && /\.(cmd|bat)$/i.test(exe)
        ? spawn([exe, 'app-server'].map(quoteWin).join(' '), { cwd: WORK, windowsHide: true, shell: true })
        : spawn(exe, ['app-server'], { cwd: WORK, windowsHide: true });
    } catch { return resolve(null); }
    const finish = (v) => { if (done) return; done = true; clearTimeout(timer); killTree(child); resolve(v); };
    const timer = setTimeout(() => finish(null), 15000);
    const send = (o) => { try { child.stdin.write(JSON.stringify(o) + '\n'); } catch {} };
    child.on('error', () => finish(null));
    child.on('close', () => finish(null));
    child.stdin.on('error', () => {});
    child.stdout.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
        let m; try { m = JSON.parse(line); } catch { continue; }
        if (m.id === 0) { send({ method: 'initialized' }); send({ method: 'model/list', id: 1, params: { cursor: null, limit: 100, includeHidden: false } }); }
        else if (m.id === 1) {
          const data = m.result?.data || [];
          finish(data.length ? data.map((x) => ({
            id: x.model || x.id, label: x.displayName || x.model || x.id,
            efforts: (x.supportedReasoningEfforts || []).map(effortName).filter(Boolean),
            defaultEffort: effortName(x.defaultReasoningEffort), isDefault: !!x.isDefault,
          })) : null);
        }
      }
    });
    send({ method: 'initialize', id: 0, params: { clientInfo: { name: 'agent-company', title: 'My agent company', version: '0.3.0' } } });
  });
}
async function discoverModels(id) {
  const exe = resolved[id] || (resolved[id] = await resolveCommand(id));
  if (!exe) return null;
  if (id === 'codex') return codexModelList(exe);
  if (id === 'gemini') {
    let list = parseModelList((await runProcess(exe, ['models', '--json'], { timeoutMs: 20000 })).stdout);
    if (!list.length) list = parseModelList((await runProcess(exe, ['models'], { timeoutMs: 20000 })).stdout);
    return list.length ? list : null;
  }
  return null;
}
const MODELS_FILE = path.join(DATA, 'models.json');
let modelCache = {};
try { modelCache = JSON.parse(fs.readFileSync(MODELS_FILE, 'utf8')); } catch {}
async function models(refresh = false) {
  const out = {};
  for (const id of Object.keys(cfg.providers)) {
    const p = cfg.providers[id], cur = CURATED[id] || { efforts: [], models: [] };
    if (refresh && id !== 'mock' && id !== 'claude') {
      const found = await discoverModels(id).catch(() => null);
      if (found) modelCache[id] = { models: found, at: new Date().toISOString() };
    }
    const cfgModels = Array.isArray(p.models) ? p.models.map((m) => (typeof m === 'string' ? { id: m } : m)) : null;
    const disc = modelCache[id]?.models;
    out[id] = {
      models: cfgModels || disc || cur.models,
      efforts: Array.isArray(p.efforts) ? p.efforts : cur.efforts,
      source: cfgModels ? 'config.json' : disc ? `listed by the CLI (${new Date(modelCache[id].at).toLocaleString()})` : 'built-in list',
    };
  }
  if (refresh) fs.writeFile(MODELS_FILE, JSON.stringify(modelCache, null, 2), () => {});
  return out;
}

// ---------- Antigravity quota (agy usage --json, agy 1.5.22+) ----------
function pctFrom(o) {
  const keys = Object.keys(o), get = (re) => { const k = keys.find((k) => re.test(k) && typeof o[k] === 'number'); return k ? o[k] : null; };
  let v;
  if ((v = get(/remaining.?fraction|fraction.?remaining|fraction.?left/i)) != null) return (1 - v) * 100;
  if ((v = get(/remaining.?perc|perc\w*.?remaining|perc\w*.?left|left.?perc/i)) != null) return 100 - v;
  if ((v = get(/used.?perc|usage.?perc|perc\w*.?used|utili[sz]ation/i)) != null) return v <= 1 && /utili/i.test(keys.join()) ? v * 100 : v;
  const limit = get(/^(limit|max|total|quota|allowance)$/i), rem = get(/^(remaining|left|available)$/i), used = get(/^(used|consumed|count)$/i);
  if (limit) { if (rem != null) return ((limit - rem) / limit) * 100; if (used != null) return (used / limit) * 100; }
  if ((v = get(/^perc(ent(age)?)?$/i)) != null) return 100 - v; // agy shows "how much is left"
  return null;
}
function parseQuotaJson(text) {
  const json = bigJson(text) || jsonLines(text).pop();
  const out = [];
  const nameOf = (o) => [o.model_group, o.modelGroup, o.group, o.groupName, o.group_name, o.display_name, o.displayName, o.model, o.name, o.label].find((x) => typeof x === 'string');
  const windowOf = (o) => [o.window, o.limit_type, o.limitType, o.period, o.duration, o.kind, o.type].find((x) => typeof x === 'string' && x.length < 20);
  const walk = (o, ctx, key, d) => {
    if (!o || typeof o !== 'object' || d > 7) return;
    if (Array.isArray(o)) { o.forEach((x) => walk(x, ctx, key, d + 1)); return; }
    const name = nameOf(o) || ctx;
    const pct = pctFrom(o);
    if (pct != null) {
      const win = windowOf(o) || (key && !/^\d+$/.test(key) && key !== name ? key : null);
      const own = nameOf(o);
      const label = [ctx, own && own !== ctx ? own : null, win].filter(Boolean).join(' · ').replace(/_/g, ' ') || 'limit';
      out.push({ label, usedPercent: Math.max(0, Math.min(100, Math.round(pct * 10) / 10)), resetsAt: resetTime(o) || resetTime({ resets_at: o.reset || o.resetTime || o.reset_time }) });
      return;
    }
    for (const [k, v] of Object.entries(o)) walk(v, name, k, d + 1);
  };
  walk(json, null, '', 0);
  return dedupeLimits(out);
}
function parseQuotaText(text) {
  const out = [];
  for (const line of String(text).split(/\r?\n/)) {
    const m = line.match(/(\d+(?:\.\d+)?)\s*%/);
    if (!m) continue;
    const label = line.slice(0, line.search(/\d/)).replace(/[│|:\-]+/g, ' ').trim().slice(0, 40) || 'limit';
    const pct = Number(m[1]);
    out.push({ label, usedPercent: /used/i.test(line) ? pct : 100 - pct, resetsAt: null });
  }
  return dedupeLimits(out);
}
// agy prints one row per limit: model group, limit name, what is left (N%, N/M or "disabled"), reset time.
// e.g. "Gemini Models<TAB>Weekly Limit Remaining<TAB>0%<TAB>2026-12-14T20:43:45Z"
function parseAgyRows(text) {
  const out = [];
  for (const raw of String(text).split(/\r?\n/)) {
    const cols = (raw.includes('\t') ? raw.split('\t') : raw.split(/\s{2,}|\s*[│|]\s*/)).map((c) => c.trim()).filter((c, i) => c || i > 1);
    if (cols.length < 3) continue;
    const [group, name, left, reset] = cols;
    if (!group || !name || !left) continue;
    let used = null, disabled = false, m;
    if ((m = left.match(/^(\d+(?:\.\d+)?)\s*%$/))) used = 100 - Number(m[1]);
    else if ((m = left.match(/^(\d+)\s*\/\s*(\d+)$/))) used = Number(m[2]) > 0 ? (1 - Number(m[1]) / Number(m[2])) * 100 : 100;
    else if (/disabled|blocked|exhausted|unavailable/i.test(left)) { used = 100; disabled = true; }
    else continue; // header or unrelated line
    const win = /five|5\s*h/i.test(name) ? '5h' : /week/i.test(name) ? 'week' : /day/i.test(name) ? 'day' : name.replace(/\s*limit\s*(remaining)?\s*/ig, ' ').trim();
    const g = group.replace(/\s*models?\s*$/i, '').trim() || group;
    out.push({ label: `${g} · ${win}`, usedPercent: Math.max(0, Math.min(100, Math.round(used * 10) / 10)),
      resetsAt: reset && !isNaN(Date.parse(reset)) ? new Date(reset).toISOString() : null, ...(disabled ? { disabled: true } : {}) });
  }
  return dedupeLimits(out);
}
let agyQuota = { at: 0, val: undefined, busy: null };
async function refreshAgyQuota() {
  const exe = resolved.gemini || (resolved.gemini = await resolveCommand('gemini'));
  if (!exe) return null;
  const at = new Date().toISOString();
  // `agy -p /usage` (same rows as `agy usage`, no model call). Falls back to `agy usage`, then its JSON form.
  const b = PROVIDERS.gemini.build({ model: '', effort: '', prompt: '/usage', exe });
  const r = await runProcess(exe, b.args, { input: b.input, timeoutMs: 25000 });
  const parsed = PROVIDERS.gemini.parse(r.stdout);
  let limits = parseAgyRows(parsed.text || r.stdout);
  if (!limits.length) limits = parseAgyRows((await runProcess(exe, ['usage'], { timeoutMs: 25000 })).stdout);
  if (!limits.length) limits = parseQuotaJson((await runProcess(exe, ['usage', '--json'], { timeoutMs: 25000 })).stdout);
  const order = (l) => (/gemini/i.test(l.label) ? 0 : 1) * 10 + (/5h/.test(l.label) ? 0 : /week/.test(l.label) ? 1 : 2);
  limits.sort((a, b) => order(a) - order(b)); // Gemini group first (Gemini boxes use it), 5h then week
  return limits.length ? { limits, at, source: 'agy usage' }
    : { limits: [], at, source: 'agy usage', note: r.code ? 'agy usage failed: update agy (agy update)' : 'agy usage returned no limits' };
}
async function agyUsage() {
  if (Date.now() - agyQuota.at > 60e3 && !agyQuota.busy) {
    agyQuota.busy = refreshAgyQuota().catch(() => null).then((v) => { agyQuota = { at: Date.now(), val: v, busy: null }; return v; });
  }
  if (agyQuota.val === undefined && agyQuota.busy) return agyQuota.busy; // first time: wait for it
  return agyQuota.val;
}

// ---------- company files (data the agents and the assistant can read) ----------
const COMPANY = !cfg.companyFolder || /^data[\\/]company$/.test(cfg.companyFolder) ? path.join(DATA, 'company') : path.resolve(ROOT, cfg.companyFolder);
const RUNS = path.join(DATA, 'runs');
fs.mkdirSync(COMPANY, { recursive: true });
fs.mkdirSync(RUNS, { recursive: true });
function listCompanyFiles() {
  const out = [];
  const walk = (dir, rel, depth) => {
    if (depth > 3 || out.length > 500) return;
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.name.startsWith('.')) continue;
      const r = rel ? `${rel}/${e.name}` : e.name, full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full, r, depth + 1);
      else if (e.isFile()) { const st = fs.statSync(full); out.push({ name: r, path: full, size: st.size, modified: new Date(st.mtimeMs).toISOString() }); }
    }
  };
  try { walk(COMPANY, '', 0); } catch {}
  return out.sort((a, b) => a.name.localeCompare(b.name));
}
// A file reference is either a name inside the company folder or an absolute path on this PC
// (Windows "Copy as path" quotes are accepted).
function resolveRef(ref) {
  const r = String(ref || '').trim().replace(/^"(.*)"$/, '$1');
  if (!r) throw new Error('No file chosen');
  if (path.isAbsolute(r)) return path.normalize(r);
  const full = path.resolve(COMPANY, r);
  if (!full.startsWith(COMPANY + path.sep)) throw new Error('Outside the company folder');
  return full;
}
const IMAGE_EXT = /\.(png|jpe?g|gif|webp)$/i;
function isTextBuf(buf) { return !buf.subarray(0, 8000).includes(0); }
function fileInfo(ref) {
  const full = resolveRef(ref);
  let st;
  try { st = fs.statSync(full); } catch { throw new Error(`Not found: ${full}`); }
  if (st.isDirectory()) {
    let count = 0;
    try { count = fs.readdirSync(full).length; } catch {}
    return { path: full, dir: full, isDir: true, entries: count, size: 0, text: false, image: false, name: path.basename(full) };
  }
  let text = false;
  try { const fd = fs.openSync(full, 'r'); const b = Buffer.alloc(Math.min(8000, st.size)); fs.readSync(fd, b, 0, b.length, 0); fs.closeSync(fd); text = isTextBuf(b); } catch {}
  return { path: full, dir: path.dirname(full), isDir: false, size: st.size, text, image: IMAGE_EXT.test(full), ext: path.extname(full).slice(1).toLowerCase(), name: path.basename(full) };
}
function readCompanyFile(ref, max = 200000) {
  const info = fileInfo(ref);
  if (info.isDir) throw new Error(`${info.path} is a folder: agents get its path and open what they need`);
  if (!info.text) throw new Error(`${info.name} is not a text file. Its path is ${info.path}; agents linked to a File box get that path and open it with their own tools.`);
  const text = fs.readFileSync(info.path, 'utf8');
  return { name: String(ref), path: info.path, size: info.size, content: text.slice(0, max), truncated: text.length > max };
}
function saveUpload(name, buf) {
  const base = path.basename(String(name || 'upload')).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_') || 'upload';
  const ext = path.extname(base), stem = base.slice(0, base.length - ext.length);
  let target = path.join(COMPANY, base), i = 2;
  while (fs.existsSync(target)) target = path.join(COMPANY, `${stem} (${i++})${ext}`);
  fs.writeFileSync(target, buf);
  return path.relative(COMPANY, target).split(path.sep).join('/');
}
function readRaw(req, limit = 300 << 20) {
  return new Promise((resolve, reject) => {
    const chunks = []; let n = 0;
    req.on('data', (d) => { n += d.length; if (n > limit) { reject(new Error('File too large (max 300 MB)')); req.destroy(); } else chunks.push(d); });
    req.on('end', () => resolve(Buffer.concat(chunks)));
  });
}

// ---------- run history ----------
function saveRun(run) {
  const id = String(run.id || (run.finishedAt || new Date().toISOString()).replace(/[:.]/g, '-')).replace(/[^\w.-]/g, ''); // a company run keeps one file, updated as it goes
  fs.writeFileSync(path.join(RUNS, `${id}.json`), JSON.stringify({ ...run, id }, null, 1));
  const files = fs.readdirSync(RUNS).filter((f) => f.endsWith('.json')).sort();
  for (const f of files.slice(0, Math.max(0, files.length - 300))) fs.unlink(path.join(RUNS, f), () => {});
  return id;
}
function listRuns(limit = 50, companyId = '') {
  const out = [];
  for (const f of fs.readdirSync(RUNS).filter((x) => x.endsWith('.json')).sort().reverse()) {
    if (out.length >= limit) break;
    try {
      const r = JSON.parse(fs.readFileSync(path.join(RUNS, f), 'utf8'));
      if (companyId && (r.companyId || 'main') !== companyId) continue;
      out.push({ id: r.id, kind: r.kind, startedAt: r.startedAt, finishedAt: r.finishedAt, boxes: (r.boxes || []).map((b) => `${b.name} (${b.status})`) });
    } catch {}
  }
  return out;
}
function readRun(id) {
  const f = path.join(RUNS, `${String(id).replace(/[^\w-]/g, '')}.json`);
  return JSON.parse(fs.readFileSync(f, 'utf8'));
}

// ---------- the autonomous company ----------
const { createRuntime } = require('./runtime');
// ---------- companies ----------
// Each company has its canvas (company.json), its runtime state, its agents' memory and conversations,
// in companies/<id>. Several companies can run at the same time. Agents' browser profiles are per company too.
const COMPANIES = path.join(DATA, 'companies');
fs.mkdirSync(COMPANIES, { recursive: true });
const companies = new Map(); // id -> { id, name, createdAt, updatedAt, nodes, edges, rt }
const okId = (id) => /^[\w-]{1,48}$/.test(String(id || ''));
const newCompanyId = () => 'c' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
// the first company keeps the browser profile names it had before there were several companies
const browserKey = (companyId, boxId) => (companyId === 'main' ? boxId : `${companyId}--${boxId}`);
const companyPath = (id) => path.join(COMPANIES, id);
function saveCompany(c) {
  const { rt, ...meta } = c;
  fs.mkdirSync(companyPath(c.id), { recursive: true });
  fs.writeFileSync(path.join(companyPath(c.id), 'company.json'), JSON.stringify(meta));
}
function runtimeFor(c) {
  return createRuntime({
    runAgent: async (params, setChild) => {
      const t0 = Date.now();
      const r = await runAgent(params, setChild);
      if (!r.notRun) record(params.provider, r, Date.now() - t0);
      return r;
    },
    withSlot, killTree, fileInfo, dataDir: companyPath(c.id), companyDir: COMPANY, companyId: c.id, workDir: WORK,
    saveRun: (run) => saveRun({ ...run, companyId: c.id, companyName: c.name }),
    defaults: { maxTurns: Number(cfg.maxTurnsPerAgent) || 0 },
    browserKey: (boxId) => browserKey(c.id, boxId),
    closeBrowser: (boxId) => closeBrowser(browserKey(c.id, boxId)).catch(() => {}),
    readText: (p, max) => readCompanyFile(p, max),
  });
}
function addCompany(meta) {
  const c = { nodes: [], edges: [], ...meta };
  c.rt = runtimeFor(c);
  companies.set(c.id, c);
  return c;
}
function loadCompanies() {
  // before several companies existed, there was one company, kept at the root of the data folder
  if (!fs.readdirSync(COMPANIES).length && ['company-state.json', 'sessions.json', 'memory.json'].some((f) => fs.existsSync(path.join(DATA, f)))) {
    const dir = companyPath('main');
    fs.mkdirSync(dir, { recursive: true });
    let graph = { nodes: [], edges: [] };
    try { graph = JSON.parse(fs.readFileSync(path.join(DATA, 'company-state.json'), 'utf8')).graph || graph; } catch {}
    for (const f of ['company-state.json', 'sessions.json', 'memory.json']) { try { fs.renameSync(path.join(DATA, f), path.join(dir, f)); } catch {} }
    const now = new Date().toISOString();
    fs.writeFileSync(path.join(dir, 'company.json'), JSON.stringify({ id: 'main', name: 'My company', createdAt: now, updatedAt: now, nodes: graph.nodes || [], edges: graph.edges || [], fromLegacy: true }));
  }
  for (const id of fs.readdirSync(COMPANIES)) {
    try { addCompany(JSON.parse(fs.readFileSync(path.join(companyPath(id), 'company.json'), 'utf8'))); }
    catch (e) { console.warn(`  Company ${id} could not be loaded: ${e.message}`); }
  }
}
loadCompanies();
const companyList = () => [...companies.values()].map((c) => {
  const i = c.rt.info();
  return { id: c.id, name: c.name, createdAt: c.createdAt, updatedAt: c.updatedAt, lastActivity: [c.updatedAt, i.lastMessageAt].filter(Boolean).sort().pop(), ...i };
}).sort((a, b) => String(b.lastActivity).localeCompare(String(a.lastActivity)));
async function deleteCompany(c) {
  await c.rt.stop().catch(() => {});
  for (const n of c.nodes || []) {
    const key = browserKey(c.id, n.id);
    await closeBrowser(key).catch(() => {});
    if (n.type !== 'agent') continue;
    for (const f of [safeId(key), `${safeId(key)}.playwright.json`, `${safeId(key)}.claude-mcp.json`]) fs.rmSync(path.join(BROWSERS, f), { recursive: true, force: true });
  }
  fs.rmSync(companyPath(c.id), { recursive: true, force: true });
  for (const f of fs.readdirSync(RUNS)) {
    try { if (JSON.parse(fs.readFileSync(path.join(RUNS, f), 'utf8')).companyId === c.id) fs.unlinkSync(path.join(RUNS, f)); } catch {}
  }
  companies.delete(c.id);
}

// ---------- company workspace tree ----------
const WORKSPACE_LAZY_DIRS = new Set(['node_modules', '.git', '__pycache__', '.venv', 'venv', '.cache', '.pytest_cache', '.mypy_cache']);
const WORKSPACE_MIME = {
  '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.xml': 'application/xml; charset=utf-8', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.ico': 'image/x-icon', '.bmp': 'image/bmp', '.avif': 'image/avif',
  '.pdf': 'application/pdf', '.mp4': 'video/mp4', '.webm': 'video/webm', '.mp3': 'audio/mpeg', '.wav': 'audio/wav',
  '.txt': 'text/plain; charset=utf-8', '.md': 'text/plain; charset=utf-8', '.markdown': 'text/plain; charset=utf-8',
  '.csv': 'text/plain; charset=utf-8', '.tsv': 'text/plain; charset=utf-8', '.log': 'text/plain; charset=utf-8',
  '.yml': 'text/plain; charset=utf-8', '.yaml': 'text/plain; charset=utf-8', '.toml': 'text/plain; charset=utf-8',
  '.ini': 'text/plain; charset=utf-8', '.env': 'text/plain; charset=utf-8', '.sql': 'text/plain; charset=utf-8',
  '.py': 'text/plain; charset=utf-8', '.ts': 'text/plain; charset=utf-8', '.tsx': 'text/plain; charset=utf-8', '.jsx': 'text/plain; charset=utf-8',
  '.c': 'text/plain; charset=utf-8', '.h': 'text/plain; charset=utf-8', '.cpp': 'text/plain; charset=utf-8', '.hpp': 'text/plain; charset=utf-8',
  '.rs': 'text/plain; charset=utf-8', '.go': 'text/plain; charset=utf-8', '.java': 'text/plain; charset=utf-8', '.rb': 'text/plain; charset=utf-8', '.php': 'text/plain; charset=utf-8',
  '.sh': 'text/plain; charset=utf-8', '.bat': 'text/plain; charset=utf-8', '.ps1': 'text/plain; charset=utf-8',
};
const pathInside = (parent, child) => {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
};
function companyWorkspaceFolders(c) {
  const def = normalizeWorkspaceFolder(`lab-${c.id || 'main'}`);
  const out = [];
  const add = (f) => { const n = normalizeWorkspaceFolder(f); if (n && !out.includes(n)) out.push(n); };
  if (def) add(def);
  for (const n of c.nodes || []) {
    if (n.type === 'agent' && n.data?.shell !== 'off' && n.data?.shellFolder?.trim()) add(n.data.shellFolder);
  }
  return out;
}
function resolveWorkspaceFolder(c, requested) {
  const folders = companyWorkspaceFolders(c);
  let pick = requested ? normalizeWorkspaceFolder(requested) : null;
  if (pick && !folders.includes(pick)) throw new Error('Workspace folder not associated with this company');
  if (!pick) {
    pick = folders.find((f) => { const w = workspaceDir(f); return w && fs.existsSync(w.dir); }) || folders[0];
  }
  const w = workspaceDir(pick);
  if (!w) throw new Error('Invalid workspace folder');
  return { folder: w.rel, dir: w.dir, folders };
}
function resolveInWorkspace(baseDir, relPath = '') {
  const clean = String(relPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
  const full = path.resolve(baseDir, clean);
  if (!pathInside(baseDir, full)) throw new Error('Outside the workspace folder');
  if (fs.existsSync(baseDir) && fs.existsSync(full)) {
    const realBase = fs.realpathSync(baseDir), realFull = fs.realpathSync(full);
    if (!pathInside(realBase, realFull)) throw new Error('Outside the workspace folder');
  }
  return full;
}
function mimeForWorkspaceFile(fullPath) {
  const ext = path.extname(fullPath).toLowerCase();
  if (WORKSPACE_MIME[ext]) return WORKSPACE_MIME[ext];
  try {
    const fd = fs.openSync(fullPath, 'r');
    const b = Buffer.alloc(4096);
    const n = fs.readSync(fd, b, 0, b.length, 0);
    fs.closeSync(fd);
    if (isTextBuf(b.subarray(0, n))) return 'text/plain; charset=utf-8';
  } catch {}
  return 'application/octet-stream';
}
function listWorkspaceTree(baseDir, subDir = '') {
  const exists = fs.existsSync(baseDir);
  if (!exists) return { exists: false, entries: [], truncated: false };
  const targetDir = subDir ? resolveInWorkspace(baseDir, subDir) : baseDir;
  let st;
  try { st = fs.statSync(targetDir); } catch { return { exists: true, entries: [], truncated: false }; }
  if (!st.isDirectory()) return { exists: true, entries: [], truncated: false };
  const realBase = fs.realpathSync(baseDir);
  const singleLevel = !!subDir;
  const maxDepth = singleLevel ? 0 : 6;
  const maxEntries = singleLevel ? 400 : 1500;
  let count = 0, truncated = false;
  const sortEntries = (list) => list.sort((a, b) => (a.type !== b.type ? (a.type === 'dir' ? -1 : 1) : a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' })));
  const walk = (dir, relPrefix, depth) => {
    let dirents;
    try { dirents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; }
    const out = [];
    for (const d of dirents) {
      if (count >= maxEntries) { truncated = true; break; }
      const full = path.join(dir, d.name);
      let isDir = d.isDirectory(), isFile = d.isFile(), size = 0, mtime = 0;
      try {
        if (d.isSymbolicLink()) {
          const real = fs.realpathSync(full);
          if (!pathInside(realBase, real)) continue;
        }
        const s = fs.statSync(full);
        isDir = s.isDirectory(); isFile = s.isFile(); size = s.size; mtime = s.mtimeMs;
      } catch { continue; }
      if (!isDir && !isFile) continue;
      count++;
      const rel = relPrefix ? `${relPrefix}/${d.name}` : d.name;
      if (isDir) {
        const lazy = singleLevel || WORKSPACE_LAZY_DIRS.has(d.name) || depth >= maxDepth || count >= maxEntries;
        out.push(lazy ? { name: d.name, path: rel, type: 'dir', lazy: true } : { name: d.name, path: rel, type: 'dir', children: walk(full, rel, depth + 1) });
      } else {
        out.push({ name: d.name, path: rel, type: 'file', size, mtime });
      }
    }
    return sortEntries(out);
  };
  const prefix = String(subDir || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  return { exists: true, entries: walk(targetDir, prefix, 0), truncated };
}
function openInOS(targetPath, reveal = false) {
  if (IS_WIN) execFile('explorer.exe', [reveal ? `/select,${targetPath}` : targetPath], () => {});
  else if (process.platform === 'darwin') execFile('open', reveal ? ['-R', targetPath] : [targetPath], () => {});
  else execFile('xdg-open', [reveal ? path.dirname(targetPath) : targetPath], () => {});
}

// ---------- http ----------
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.json': 'application/json' };
function send(res, code, body, type = 'application/json') {
  res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}
function readBody(req, limit = 4 << 20) {
  return new Promise((resolve, reject) => {
    let b = '';
    req.on('data', (d) => { b += d; if (b.length > limit) { reject(new Error('Body too large')); req.destroy(); } });
    req.on('end', () => { try { resolve(b ? JSON.parse(b) : {}); } catch (e) { reject(e); } });
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  try {
    if (url.pathname === '/api/health') return send(res, 200, { platform: process.platform, timeoutSec: cfg.timeoutSec, providers: await health() });
    if (url.pathname === '/api/quotas') return send(res, 200, await quotas());
    if (url.pathname === '/api/models') return send(res, 200, await models(url.searchParams.has('refresh')));
    if (url.pathname === '/api/files') return send(res, 200, { folder: COMPANY, files: listCompanyFiles() });
    if (url.pathname === '/api/files/info') {
      try { return send(res, 200, fileInfo(url.searchParams.get('ref'))); } catch (e) { return send(res, 200, { error: e.message }); }
    }
    if (url.pathname === '/api/files/upload' && req.method === 'POST') {
      try { return send(res, 200, { name: saveUpload(url.searchParams.get('name'), await readRaw(req)) }); } catch (e) { return send(res, 200, { error: e.message }); }
    }
    if (url.pathname === '/api/files/read') {
      try { return send(res, 200, readCompanyFile(url.searchParams.get('name'), Number(url.searchParams.get('max')) || 200000)); }
      catch (e) { return send(res, 200, { error: e.code === 'ENOENT' ? `No file named ${url.searchParams.get('name')} in the company folder` : e.message }); }
    }
    if (url.pathname === '/api/browsers') return send(res, 200, await browserStatus(String(url.searchParams.get('ids') || '').split(',').filter(Boolean)));
    if (url.pathname === '/api/browsers/tabs') {
      const { pages } = await pageTargets(url.searchParams.get('id'));
      return send(res, 200, pages.map((t) => ({ id: t.id, title: t.title, url: t.url })));
    }
    if (url.pathname === '/api/browsers/start' && req.method === 'POST') {
      const b = await readBody(req);
      try {
        await returning.get(b.id);
        if (!(await livePort(b.id))) await launchBrowser(b.id, { headless: b.headless !== false, label: b.label });
        return send(res, 200, { ok: true });
      } catch (e) { return send(res, 200, { error: e.message }); }
    }
    // reopen in a normal window (for tricky logins), or back in the background ("background"), with the same pages
    if ((url.pathname === '/api/browsers/window' || url.pathname === '/api/browsers/background') && req.method === 'POST') {
      const toWindow = url.pathname.endsWith('/window');
      const b = await readBody(req);
      await returning.get(b.id);
      const cur = agentBrowsers.get(b.id);
      if (cur?.activeRuns) return send(res, 200, { error: 'The agent is using this browser. Wait until its run ends.' });
      try {
        // "Done" on a window that was closed by hand a moment ago: it is in the background already
        if (!toWindow && cur?.headless && await livePort(b.id)) return send(res, 200, { ok: true });
        // keep its pages: the tab you were looking at first, then the others (cookies and logins are in the profile anyway)
        const { pages } = await pageTargets(b.id).catch(() => ({ pages: [] }));
        const watched = b.target || [...views.values()].find((v) => v.id === b.id && v.clients.size)?.target;
        const urls = [...pages].sort((x, y) => (y.id === watched) - (x.id === watched)).map((t) => t.url).filter(keepUrl).slice(0, 8);
        await closeBrowser(b.id); await sleep(600);
        const nb = await launchBrowser(b.id, { headless: !toWindow, label: b.label || cur?.label });
        if (!toWindow) nb.mode = 'agent'; // back to normal: it closes again after a while without use
        else cameBack.delete(b.id);
        const opened = await openPages(nb.port, urls);
        nb.seen = [{ at: Date.now(), urls }]; // a window closed right away still gets these pages back
        return send(res, 200, { ok: true, reopened: opened, ...(urls.length && !opened ? { error: 'The browser reopened, but the page could not be reopened in it.' } : {}) });
      }
      catch (e) { return send(res, 200, { error: e.message }); }
    }
    if (url.pathname === '/api/browsers/stop' && req.method === 'POST') {
      const b = await readBody(req);
      if (agentBrowsers.get(b.id)?.activeRuns) return send(res, 200, { error: 'The agent is using this browser. Stop the run first.' });
      await closeBrowser(b.id);
      return send(res, 200, { ok: true });
    }
    if (url.pathname === '/api/browsers/input' && req.method === 'POST') {
      try { await browserInput(await readBody(req)); return send(res, 200, { ok: true }); } catch (e) { return send(res, 200, { error: e.message }); }
    }
    if (url.pathname === '/api/browsers/stream') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
      try {
        const v = await viewSession(url.searchParams.get('id'), url.searchParams.get('target'));
        v.clients.add(res);
        res.write(`event: target\ndata: ${JSON.stringify({ target: v.target })}\n\n`);
        if (v.last) res.write(v.last);
        req.on('close', () => {
          v.clients.delete(res);
          setTimeout(() => { if (!v.clients.size) { v.send('Page.stopScreencast').finally(() => { try { v.ws.close(); } catch {} }); } }, 8000);
        });
      } catch (e) { res.write(`event: problem\ndata: ${JSON.stringify({ error: e.message })}\n\n`); res.end(); }
      return;
    }
    // companies
    if (url.pathname === '/api/companies' && req.method === 'GET') return send(res, 200, companyList());
    if (url.pathname === '/api/companies' && req.method === 'POST') {
      const body = await readBody(req, 16 << 20), now = new Date().toISOString();
      const c = addCompany({ id: newCompanyId(), name: String(body.name || 'Untitled company').slice(0, 80), createdAt: now, updatedAt: now,
        nodes: Array.isArray(body.nodes) ? body.nodes : [], edges: Array.isArray(body.edges) ? body.edges : [] });
      saveCompany(c);
      return send(res, 200, { id: c.id });
    }
    const wm = url.pathname.match(/^\/api\/companies\/([\w-]+)\/workspace(?:\/(open|raw)(?:\/(.*))?)?$/);
    if (wm) {
      const c = companies.get(wm[1]), sub = wm[2] || '';
      if (!c || !okId(wm[1])) return send(res, 404, { error: 'This company no longer exists' });
      if (!sub && req.method === 'GET') {
        try {
          const { folder, dir, folders } = resolveWorkspaceFolder(c, url.searchParams.get('folder') || '');
          const subDir = url.searchParams.get('dir') || '';
          return send(res, 200, { folder, path: dir, folders, dir: subDir, ...listWorkspaceTree(dir, subDir) });
        } catch (e) { return send(res, 400, { error: e.message }); }
      }
      if (sub === 'open' && req.method === 'POST') {
        try {
          const body = await readBody(req);
          const { folder, dir } = resolveWorkspaceFolder(c, body.folder || '');
          const rel = String(body.path || '').trim();
          if (!rel && !fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
          const target = rel ? resolveInWorkspace(dir, rel) : dir;
          if (!fs.existsSync(target)) return send(res, 404, { error: 'File or folder no longer exists' });
          openInOS(target, !!body.reveal && !!rel);
          return send(res, 200, { ok: true, folder, path: target });
        } catch (e) { return send(res, 400, { error: e.message }); }
      }
      if (sub === 'raw' && req.method === 'GET') {
        const rest = wm[3] || '';
        const slash = rest.indexOf('/');
        if (slash <= 0) return send(res, 400, 'missing file path', 'text/plain');
        let folder, relPath;
        try {
          folder = decodeURIComponent(rest.slice(0, slash));
          relPath = rest.slice(slash + 1).split('/').map((s) => decodeURIComponent(s)).join('/');
        } catch { return send(res, 400, 'invalid path encoding', 'text/plain'); }
        let full;
        try {
          const { dir } = resolveWorkspaceFolder(c, folder);
          full = resolveInWorkspace(dir, relPath);
        } catch (e) { return send(res, 403, e.message, 'text/plain'); }
        let st;
        try { st = fs.statSync(full); } catch { return send(res, 404, 'not found', 'text/plain'); }
        if (st.isDirectory()) {
          const idx = path.join(full, 'index.html');
          if (fs.existsSync(idx) && fs.statSync(idx).isFile()) { full = idx; st = fs.statSync(idx); }
          else return send(res, 404, 'not a file', 'text/plain');
        }
        if (!st.isFile()) return send(res, 404, 'not a file', 'text/plain');
        res.writeHead(200, { 'Content-Type': mimeForWorkspaceFile(full), 'Content-Length': st.size, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
        const stream = fs.createReadStream(full);
        stream.on('error', () => { if (!res.headersSent) send(res, 500, 'read error', 'text/plain'); else res.end(); });
        stream.pipe(res);
        return;
      }
      return send(res, 404, { error: 'unknown workspace route' });
    }
    const cm = url.pathname.match(/^\/api\/companies\/([\w-]+)(?:\/(\w+))?$/);
    if (cm) {
      const c = companies.get(cm[1]), action = cm[2];
      if (!c || !okId(cm[1])) return send(res, 404, { error: 'This company no longer exists' });
      if (!action && req.method === 'GET') { const { rt, ...meta } = c; return send(res, 200, meta); }
      if (!action && req.method === 'PUT') {
        const body = await readBody(req, 16 << 20);
        if (typeof body.name === 'string' && body.name.trim()) c.name = body.name.trim().slice(0, 80);
        if (Array.isArray(body.nodes) && Array.isArray(body.edges)) { c.nodes = body.nodes; c.edges = body.edges; c.rt.update({ nodes: c.nodes, edges: c.edges }); }
        if (body.fromLegacy === false) delete c.fromLegacy;
        if (!body.quiet) c.updatedAt = new Date().toISOString();
        saveCompany(c);
        return send(res, 200, { ok: true });
      }
      if (!action && req.method === 'DELETE') { await deleteCompany(c); return send(res, 200, { ok: true }); }
      if (action === 'state') return send(res, 200, c.rt.snapshot());
      if (action === 'events') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
        res.write(`data: ${JSON.stringify({ type: 'snapshot', ...c.rt.snapshot() })}\n\n`);
        const off = c.rt.subscribe((ev) => res.write(`data: ${JSON.stringify(ev)}\n\n`));
        const ka = setInterval(() => res.write(': keep-alive\n\n'), 20000);
        req.on('close', () => { off(); clearInterval(ka); });
        return;
      }
      if (req.method === 'POST') {
        const body = await readBody(req, 16 << 20);
        // the canvas sent with an action is saved first: the company always works on what you see
        if (Array.isArray(body.nodes) && Array.isArray(body.edges)) { c.nodes = body.nodes; c.edges = body.edges; c.updatedAt = new Date().toISOString(); saveCompany(c); }
        const g = { nodes: c.nodes, edges: c.edges };
        try {
          if (action === 'start') c.rt.start({ ...g, settings: {} });
          else if (action === 'stop') await c.rt.stop();
          else if (action === 'message') c.rt.message({ to: body.to, text: body.text, ...g });
          else if (action === 'wake') c.rt.wake({ id: body.id, ...g });
          else if (action === 'restart') c.rt.restart({ id: body.id, ...g });
          else if (action === 'forget') c.rt.forget(body.id);
          else if (action === 'reset') c.rt.reset();
          else return send(res, 404, { error: 'unknown action' });
          return send(res, 200, { ok: true });
        } catch (e) { return send(res, 200, { error: e.message }); }
      }
    }
    if (url.pathname === '/api/runs' && req.method === 'POST') return send(res, 200, { id: saveRun(await readBody(req, 16 << 20)) });
    if (url.pathname === '/api/runs') return send(res, 200, listRuns(Number(url.searchParams.get('limit')) || 50, url.searchParams.get('company') || ''));
    if (url.pathname.startsWith('/api/runs/')) {
      try { return send(res, 200, readRun(decodeURIComponent(url.pathname.slice(10)))); }
      catch { return send(res, 200, { error: 'No such run' }); }
    }
    if (url.pathname === '/api/run' && req.method === 'POST') {
      const body = await readBody(req);
      let child = null, aborted = false;
      res.on('close', () => { if (!res.writableEnded) { aborted = true; killTree(child); } });
      const t0 = Date.now();
      const r = await withSlot(body.provider, () => (aborted ? { error: 'aborted' } : runAgent(body, (c) => { child = c; })));
      const ms = Date.now() - t0;
      if (!aborted && !r.notRun) record(body.provider, r, ms);
      if (res.writableEnded || aborted) return;
      return send(res, 200, { ...r, ms });
    }
    // static
    let file = url.pathname === '/' ? '/index.html' : decodeURIComponent(url.pathname);
    const full = path.normalize(path.join(ROOT, 'public', file));
    if (!full.startsWith(path.join(ROOT, 'public'))) return send(res, 403, 'forbidden', 'text/plain');
    fs.readFile(full, (err, buf) => {
      if (err) return send(res, 404, 'not found', 'text/plain');
      send(res, 200, buf, MIME[path.extname(full)] || 'application/octet-stream');
    });
  } catch (e) {
    send(res, 500, { error: e.message });
  }
});

server.listen(PORT, '127.0.0.1', async () => {
  console.log(`\n  My agent company running at  http://localhost:${PORT}\n  Company files folder:     ${COMPANY}\n  Logins, memory, history:  ${DATA}\n`);
  const h = await health();
  for (const [id, v] of Object.entries(h)) {
    console.log(`  ${v.found ? '✔' : '✘'} ${v.label.padEnd(21)} ${v.path || 'not found'}`);
    if (v.hint) console.log(`      ${v.hint}`);
  }
  if (hasApiKeyVar()) {
    console.log(cfg.providers.claude?.useApiKey
      ? '\n  ANTHROPIC_API_KEY is set and "useApiKey" is on: Claude agents are charged to that API account.'
      : '\n  ANTHROPIC_API_KEY is set on this PC: it is not passed to Claude, which runs on your subscription login.');
  }
  console.log('\n  Ctrl+C to stop.\n');
  if (!Object.keys(modelCache).length) models(true).catch(() => {});
  if (process.argv.includes('--open')) {
    const url = `http://localhost:${PORT}`;
    if (IS_WIN) execFile('cmd', ['/c', 'start', '', url], { windowsHide: true }, () => {});
    else execFile(process.platform === 'darwin' ? 'open' : 'xdg-open', [url], () => {});
  }
});
server.on('error', (e) => {
  console.error(e.code === 'EADDRINUSE' ? `Port ${PORT} is busy: My agent company may already be running at http://localhost:${PORT}` : e.message);
  process.exit(1);
});
