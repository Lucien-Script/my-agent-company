// Shared client helpers. The company itself runs in the server (runtime.js): every agent works in its own
// loop of turns, and links are two-way message channels.

export const PROVIDERS = {
  claude: { label: 'Claude', color: '#D97757' },
  codex: { label: 'GPT', color: '#10A37F' },
  gemini: { label: 'Gemini', color: '#4C8DF6' },
  mock: { label: 'Mock', color: '#8A8F98' },
};
export const providerLabel = (p) => PROVIDERS[p]?.label || p;
export const nodeLabel = (n) => n?.data?.name || n?.data?.title || n?.type || 'box';

// Browser setting of an agent box: 'own' (its own browser, default) or 'off' ("chrome" from older versions counts as "own")
export const browserMode = (d) => (d?.provider === 'mock' || d?.browser === 'off' ? 'off' : 'own');

// One-off call to a CLI (used by the assistant).
export async function callAgent({ provider, model, effort, prompt, signal, dirs, images, browser }) {
  const r = await fetch('/api/run', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ provider, model, effort, prompt, dirs, images, browser }),
    signal,
  });
  const j = await r.json();
  if (j.error) throw new Error(j.error);
  return j; // { text, usage: {in,out}, limits, ms }
}

// Companies, kept by the server: each has its canvas, its runtime, its agents' memory and browsers
const req = (url, method = 'GET', body) => fetch(url, {
  method, headers: body ? { 'Content-Type': 'application/json' } : undefined, body: body ? JSON.stringify(body) : undefined,
}).then((r) => r.json()).catch((e) => ({ error: e.message }));
export const api = {
  list: () => req('/api/companies'),
  create: (name, nodes = [], edges = []) => req('/api/companies', 'POST', { name, nodes, edges }),
  get: (id) => req(`/api/companies/${id}`),
  save: (id, patch) => req(`/api/companies/${id}`, 'PUT', patch),
  remove: (id) => req(`/api/companies/${id}`, 'DELETE'),
  start: (id, graph) => req(`/api/companies/${id}/start`, 'POST', graph),
  stop: (id) => req(`/api/companies/${id}/stop`, 'POST', {}),
  message: (id, to, text, graph) => req(`/api/companies/${id}/message`, 'POST', { to, text, ...graph }),
  wake: (id, boxId, graph) => req(`/api/companies/${id}/wake`, 'POST', { id: boxId, ...graph }),
  forget: (id, boxId) => req(`/api/companies/${id}/forget`, 'POST', { id: boxId }),
  restart: (id, boxId, graph) => req(`/api/companies/${id}/restart`, 'POST', { id: boxId, ...graph }),
  reset: (id) => req(`/api/companies/${id}/reset`, 'POST', {}),
  workspace: (id, folder = '', dir = '') => {
    const qs = new URLSearchParams();
    if (folder) qs.set('folder', folder);
    if (dir) qs.set('dir', dir);
    const q = qs.toString();
    return req(`/api/companies/${id}/workspace${q ? `?${q}` : ''}`);
  },
  workspaceOpen: (id, body) => req(`/api/companies/${id}/workspace/open`, 'POST', body),
};
export const workspaceFileUrl = (companyId, folder, relPath) => `/api/companies/${encodeURIComponent(companyId)}/workspace/raw/${encodeURIComponent(folder)}/${String(relPath || '').split('/').map(encodeURIComponent).join('/')}`;
// Agents' browser profiles are per company (the first company keeps its old profile names)
export const browserKey = (companyId, boxId) => (companyId === 'main' ? boxId : `${companyId}--${boxId}`);
