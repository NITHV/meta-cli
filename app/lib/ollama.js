// Open-source models through Ollama. Claude Code stays the agent; only the model behind it
// changes: Ollama speaks the Anthropic Messages API, so pointing ANTHROPIC_BASE_URL at it is enough.
// A tab's model is stored as "ollama:<name>", e.g. "ollama:llama3.2:1b" or "ollama:glm-5.2:cloud".
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const PREFIX = 'ollama:';
const HOST = (() => {
  const h = (process.env.OLLAMA_HOST || '127.0.0.1:11434').replace(/^https?:\/\//, '').replace(/\/$/, '');
  return `http://${h.startsWith('0.0.0.0') ? h.replace('0.0.0.0', '127.0.0.1') : h}`;
})();
// Context Tando asks for when it starts Ollama itself. Claude Code's system prompt alone is
// ~15k tokens; Ollama's small default would cut it off and the model would lose its tools.
const CONTEXT = '32768';

const isOllama = (model) => typeof model === 'string' && model.startsWith(PREFIX);
const nameOf = (model) => model.slice(PREFIX.length);

/** Env for a Claude Code process on an Ollama model. Every model slot points at the same model,
 *  so background calls (titles, subagents) don't ask Ollama for a Claude model it doesn't have. */
function env(model) {
  const m = nameOf(model);
  return {
    ANTHROPIC_BASE_URL: HOST,
    ANTHROPIC_AUTH_TOKEN: 'ollama',
    ANTHROPIC_API_KEY: '',
    ANTHROPIC_MODEL: m,
    ANTHROPIC_DEFAULT_OPUS_MODEL: m,
    ANTHROPIC_DEFAULT_SONNET_MODEL: m,
    ANTHROPIC_DEFAULT_HAIKU_MODEL: m,
    ANTHROPIC_SMALL_FAST_MODEL: m,
    CLAUDE_CODE_SUBAGENT_MODEL: m,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  };
}

async function getJson(url, ms = 3000, init = {}) {
  const r = await fetch(url, { ...init, signal: AbortSignal.timeout(ms) });
  if (!r.ok) throw Object.assign(new Error(`HTTP ${r.status}`), { status: r.status });
  return r.json();
}

const running = () => getJson(`${HOST}/api/version`, 1500).then(() => true, () => false);

function exe() {
  const dir = path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'Programs', 'Ollama');
  const local = path.join(dir, 'ollama.exe');
  return fs.existsSync(local) ? local : 'ollama'; // else hope it's on PATH
}

let starting = null;
/** Start `ollama serve` if nothing answers. Resolves when it does; rejects if Ollama is missing. */
function ensureRunning() {
  starting ??= (async () => {
    if (await running()) return;
    const child = spawn(exe(), ['serve'], {
      detached: true, stdio: 'ignore', windowsHide: true,
      env: { ...process.env, OLLAMA_CONTEXT_LENGTH: process.env.OLLAMA_CONTEXT_LENGTH || CONTEXT },
    });
    let failed = null;
    child.on('error', (e) => { failed = e; });
    child.unref();
    for (let i = 0; i < 40 && !failed; i++) {
      await new Promise((r) => setTimeout(r, 250));
      if (await running()) return;
    }
    throw new Error(failed?.code === 'ENOENT'
      ? 'Ollama isn\'t installed. Get it from ollama.com, then try again.'
      : 'Ollama didn\'t start. Open the Ollama app, then try again.');
  })().finally(() => { starting = null; });
  return starting;
}

let cloudCache = { at: 0, list: [] };
/** Ollama's hosted open models (free tier after `ollama signin`). Names as the local server takes them. */
async function cloudModels() {
  if (Date.now() - cloudCache.at < 3600e3 && cloudCache.list.length) return cloudCache.list;
  try {
    const j = await getJson('https://ollama.com/api/tags', 6000);
    const list = (j.models || []).map((m) => String(m.name))
      .filter((n) => /^[\w.:-]+$/.test(n))
      .map((n) => (n.includes(':') ? `${n}-cloud` : `${n}:cloud`));
    cloudCache = { at: Date.now(), list };
  } catch { /* offline: keep whatever we had */ }
  return cloudCache.list;
}

/** Local models that can call tools (Claude Code can't work without them), plus cloud models. */
async function listModels() {
  const up = await running();
  let local = [];
  if (up) {
    try {
      const j = await getJson(`${HOST}/api/tags`);
      local = (j.models || [])
        .filter((m) => !m.remote_host && (!m.capabilities || m.capabilities.includes('tools')))
        .map((m) => ({ name: m.name, size: m.size || 0, params: m.details?.parameter_size || '' }));
    } catch { /* treat as none */ }
  }
  const cloud = await cloudModels();
  return { running: up, host: HOST, local, cloud, signedIn: up && cloud.length ? await signedIn(cloud[0]) : null };
}

/** A one-token request tells us whether cloud models will answer (401 until `ollama signin`). */
async function signedIn(model) {
  try {
    await getJson(`${HOST}/v1/messages`, 15000, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': 'ollama' },
      body: JSON.stringify({ model, max_tokens: 1, messages: [{ role: 'user', content: 'hi' }] }),
    });
    return true;
  } catch (e) { return e.status === 401 || e.status === 403 ? false : null; }
}

/** Short label for chips: "ollama:glm-5.2:cloud" -> "glm-5.2 ☁". */
const label = (model) => nameOf(model).replace(/[-:]cloud$/, ' ☁');

module.exports = { PREFIX, HOST, isOllama, nameOf, env, ensureRunning, listModels, label };
