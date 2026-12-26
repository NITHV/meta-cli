// The link between Claude Code and Tando.
//
// Every Claude tab starts with its own settings file (`claude --settings <file>`): hooks that POST
// to a localhost server here, and a status line that reports the model, context and plan limits.
// Nothing is read off the screen, so a new Claude Code look can't break it.
//
// Permission prompts: Claude sends PermissionRequest and shows its own prompt at the same time;
// whoever answers first wins. Tando keeps that request open, so it can show exactly what is being
// asked in any window or on the phone, and answer by replying to it instead of typing keys.
'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { exec, execFile } = require('node:child_process');
const R = require('./requests');

const EDIT_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
const SHELL_TOOLS = new Set(['Bash', 'PowerShell']);
const FIRST_HTTP_VERSION = [2, 1, 335]; // the first Claude Code with every event used below
const HOLD_SECONDS = 24 * 3600; // a prompt can wait overnight

const newer = (v, min) => { for (let i = 0; i < 3; i++) if (v[i] !== min[i]) return v[i] > min[i]; return true; };

function createBridge(ctx) {
  const secret = crypto.randomBytes(16).toString('hex');
  const pending = new Map(); // tab -> [{ id, tool, input, suggestions, agent, at, res }]
  const before = new Map(); // `${tab}\0${tool_use_id}` -> snapshot taken before a shell command
  let base = '';
  let legacy = false; // an old Claude Code: command hooks through hook.js, no request details
  const dir = path.join(ctx.userData, 'sessions');

  // ------------------------------------------------------------ requests

  const view = (tab, r) => R.publicRequest(r, ctx.rootOf?.(tab) || '');
  const first = (tab) => pending.get(tab)?.[0] || null;
  const reply = (req, obj) => {
    if (!req.res || req.res.writableEnded || req.res.destroyed) return false;
    req.done = true;
    if (obj) { req.res.setHeader('content-type', 'application/json'); req.res.end(JSON.stringify(obj)); } else req.res.end();
    return true;
  };
  function drop(tab, match) {
    const list = pending.get(tab);
    if (!list) return false;
    const gone = list.filter(match);
    if (!gone.length) return false;
    const rest = list.filter((r) => !gone.includes(r));
    if (rest.length) pending.set(tab, rest); else pending.delete(tab);
    for (const r of gone) reply(r, null); // no decision: Claude's own prompt already settled it
    return true;
  }
  const clear = (tab) => drop(tab, () => true);
  /** Show the next request of this tab, or put it back to work when none is left. A turn that already
   *  ended stays ended: a tool result can arrive just after Stop or Interrupt. */
  function settle(tab) {
    const next = first(tab);
    if (next) ctx.setStatus(tab, 'needs', { message: R.shortLabel(R.describe(next.tool, next.input)), request: view(tab, next) });
    else if (['needs', 'working'].includes(ctx.statusOf(tab))) ctx.setStatus(tab, 'working');
  }

  /** Answer from the window, a toast or the phone. Returns true when Claude got the answer. */
  function answer(tab, reqId, ans) {
    const req = first(tab);
    if (!req || req.id !== reqId) return false; // already answered, or a different prompt is up now
    const obj = R.decisionFor(req, ans);
    if (!obj || !reply(req, obj)) return false;
    drop(tab, (r) => r === req);
    settle(tab);
    return true;
  }

  /** Keys typed into the terminal. A choice there answers Claude's prompt, but no hook says so:
   *  a long command would show "needs you" until it ends. 1 is Yes, and the
   *  number of No is read off the screen. Enter takes the highlighted one, usually Yes; if it was No, Interrupt or Stop corrects it. */
  function typed(tab, data) {
    const req = first(tab);
    if (!req || !/^([1-9]|\r|\x1b)$/.test(data)) return;
    if (R.describe(req.tool, req.input).kind !== 'permission') return; // questions and plans report back at once
    const no = R.noKey(ctx.outputOf?.(tab));
    const yes = data === '\r' || data === '1' || (data !== '\x1b' && (no ? data !== no : data === '2' && R.alwaysOption(req.suggestions)));
    drop(tab, (r) => r === req);
    if (yes || first(tab)) settle(tab); else ctx.setStatus(tab, 'idle');
  }

  // ------------------------------------------------------------ events from Claude Code

  const same = (r, j) => r.tool === j.tool_name && JSON.stringify(r.input) === JSON.stringify(j.tool_input);

  async function onEvent(tab, j, res) {
    const ev = j.hook_event_name;
    const main = !j.agent_id;
    if (main && j.session_id && ev !== 'SessionEnd') ctx.onConversation?.(tab, String(j.session_id));
    if (j.model || j.context_window) ctx.onMeta(tab, { modelId: typeof j.model === 'string' ? j.model : '' });
    switch (ev) {
      case 'UserPromptSubmit':
        // Also fires for a message queued while Claude works, when a request may be open: keep that one.
        if (first(tab)) settle(tab); else ctx.setStatus(tab, 'working');
        ctx.onPrompt?.(tab, String(j.prompt || ''));
        break;
      case 'PreToolUse': {
        // A background subagent keeps using tools after the main turn is done: that tab stays "done".
        if (!first(tab) && (main || ctx.statusOf(tab) !== 'done')) ctx.setStatus(tab, 'working');
        const file = j.tool_input?.file_path || j.tool_input?.notebook_path;
        if (EDIT_TOOLS.has(j.tool_name) && file) ctx.trackChange(tab, file, 'pre', j.tool_name);
        // Claude waits for this reply, so the picture is guaranteed to be from before the command.
        if (SHELL_TOOLS.has(j.tool_name) && !R.isReadOnlyCommand(j.tool_input?.command)) {
          const snap = await ctx.shellBefore(tab);
          if (snap) before.set(`${tab}\0${j.tool_use_id}`, snap);
        }
        break;
      }
      case 'PostToolUse':
      case 'PostToolUseFailure': {
        drop(tab, (r) => same(r, j));
        settle(tab);
        const file = j.tool_input?.file_path || j.tool_input?.notebook_path;
        if (EDIT_TOOLS.has(j.tool_name) && file) ctx.trackChange(tab, file, 'post', j.tool_name);
        const key = `${tab}\0${j.tool_use_id}`;
        if (before.has(key)) {
          const snap = before.get(key);
          before.delete(key);
          await ctx.shellAfter(tab, snap, String(j.tool_input?.command || ''));
        }
        break;
      }
      case 'PermissionRequest': {
        const req = { id: crypto.randomUUID(), tool: String(j.tool_name || ''), input: j.tool_input || {}, suggestions: j.permission_suggestions || [], agent: j.agent_id || '', at: Date.now(), res };
        pending.set(tab, [...(pending.get(tab) || []), req]);
        // Claude closed the request itself (tab closed, or its time ran out): it can't be answered here any more.
        res.on('close', () => { if (!req.done && drop(tab, (r) => r === req)) settle(tab); });
        settle(tab);
        return 'held';
      }
      case 'Notification':
        onNotification(tab, j);
        break;
      case 'Stop':
        if (main) { clear(tab); ctx.setStatus(tab, 'done', { message: R.oneLine(j.last_assistant_message, 200) }); }
        break;
      case 'StopFailure':
        clear(tab);
        ctx.setStatus(tab, 'needs', { message: j.error === 'rate_limit' ? 'Stopped: you reached your usage limit' : `Stopped by an error: ${R.oneLine(String(j.error || 'unknown').replace(/_/g, ' '), 80)}` });
        break;
      case 'Interrupt':
        clear(tab);
        ctx.setStatus(tab, 'idle');
        break;
      case 'SessionEnd':
        clear(tab);
        break;
      default:
    }
    return null;
  }

  function onNotification(tab, j) {
    const t = j.notification_type;
    if (first(tab)) return; // the request itself already says more
    if (t === 'permission_prompt' || t === 'agent_needs_input' || t === 'elicitation_dialog' || t === 'elicitation_url_dialog') {
      if (ctx.statusOf(tab) !== 'done') ctx.setStatus(tab, 'needs', { message: String(j.message || 'Waiting for you') });
    }
  }

  /** Events from hook.js, for Claude Code versions without HTTP hooks. */
  function onLegacy({ tab, event, message, tool, file }) {
    const m = String(message || '');
    if (event === 'pre' || event === 'post') {
      ctx.setStatus(tab, 'working');
      if (EDIT_TOOLS.has(tool) && file) ctx.trackChange(tab, file, event, tool);
    } else if (event === 'working') ctx.setStatus(tab, 'working');
    else if (event === 'done') ctx.setStatus(tab, 'done');
    // "needs your permission" -> needs you. "waiting for your input" after a finished turn stays done.
    else if (event === 'notify' && (/permission|approve|allow/i.test(m) || ctx.statusOf(tab) === 'working')) ctx.setStatus(tab, 'needs', { message: m });
  }

  // ------------------------------------------------------------ status line: model, context, limits

  function onStatusLine(tab, j) {
    const cw = j.context_window || {};
    if (j.session_id) ctx.onConversation?.(tab, String(j.session_id));
    ctx.onMeta(tab, {
      modelId: j.model?.id || '', modelName: j.model?.display_name || '',
      context: typeof cw.used_percentage === 'number' ? cw.used_percentage : null, contextSize: cw.context_window_size || 0,
      title: String(j.session_name || ''), cacheExpires: j.prompt_cache?.expires_at || 0,
    });
    if (j.rate_limits) ctx.onLimits(tab, readLimits(j.rate_limits));
  }
  const readLimits = (r) => Object.fromEntries(['five_hour', 'seven_day'].filter((k) => typeof r[k]?.used_percentage === 'number')
    .map((k) => [k, { used: r[k].used_percentage, resetsAt: (r[k].resets_at || 0) * 1000 }]));

  // ------------------------------------------------------------ server

  let server = null;
  const body = (req, max) => new Promise((resolve, reject) => {
    const parts = [];
    let size = 0;
    req.on('data', (d) => { size += d.length; if (size > max) { req.destroy(); reject(new Error('too large')); } else parts.push(d); });
    req.on('end', () => resolve(Buffer.concat(parts).toString('utf8')));
    req.on('error', reject);
  });

  async function handle(req, res) {
    const u = new URL(req.url, 'http://127.0.0.1');
    const key = u.searchParams.get('k') || '';
    if (req.method !== 'POST' || key.length !== secret.length || !crypto.timingSafeEqual(Buffer.from(key), Buffer.from(secret))) { res.writeHead(403); return res.end(); }
    let j = {};
    try { j = JSON.parse(await body(req, 64 << 20)); } catch { res.writeHead(400); return res.end(); }
    const tab = u.searchParams.get('tab') || j.tab || '';
    // Never let a problem here hold up Claude: answer with "no decision" whatever happens.
    let held = null;
    try {
      if (ctx.isLive(tab)) {
        if (u.pathname === '/claude') held = await onEvent(tab, j, res);
        else if (u.pathname === '/statusline') onStatusLine(tab, j);
        else if (u.pathname === '/hook') onLegacy(j);
      }
    } catch (e) { ctx.onError?.(e); }
    if (held !== 'held' && !res.writableEnded) res.end();
  }

  function start() {
    fs.rmSync(dir, { recursive: true, force: true }); // settings files of a previous run point at a dead port
    fs.mkdirSync(dir, { recursive: true });
    return new Promise((resolve, reject) => {
      server = http.createServer((q, s) => { handle(q, s).catch(() => { if (!s.writableEnded) s.end(); }); });
      server.requestTimeout = 0;
      server.on('error', reject);
      server.listen(0, '127.0.0.1', () => { base = `http://127.0.0.1:${server.address().port}`; resolve(); });
    });
  }

  /** Old versions ignore or reject hooks they don't know, so ask once which kind this is. */
  function checkVersion(exe) {
    return new Promise((resolve) => {
      if (!exe) return resolve(null);
      const done = (_e, out) => {
        const m = /(\d+)\.(\d+)\.(\d+)/.exec(String(out || ''));
        if (m) legacy = !newer(m.slice(1).map(Number), FIRST_HTTP_VERSION);
        resolve(m ? m[0] : null);
      };
      const opts = { timeout: 8000, windowsHide: true, env: ctx.cleanEnv() };
      // An npm install is a .cmd, which only a shell can start. Not knowing the version must never stop Tando.
      try { if (/\.(cmd|bat)$/i.test(exe)) exec(`"${exe}" --version`, opts, done); else execFile(exe, ['--version'], opts, done); } catch (e) { ctx.onError?.(e); resolve(null); }
    });
  }

  // ------------------------------------------------------------ settings per tab

  const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8').replace(/^\uFEFF/, '')); } catch { return {}; } };
  /** `--settings` would replace the user's own status line. If they have one, leave it alone. */
  const ownStatusLine = (cwd) => [path.join(os.homedir(), '.claude', 'settings.json'), path.join(cwd, '.claude', 'settings.json'), path.join(cwd, '.claude', 'settings.local.json')]
    .some((f) => !!readJson(f).statusLine);

  function settingsFor(tab, cwd) {
    const url = (p) => `${base}/${p}?tab=${tab}&k=${secret}`;
    let settings;
    if (legacy) {
      const cmd = (ev) => [{ type: 'command', command: `node "${path.join(ctx.appDir, 'hook.js')}" ${ev}`, timeout: 5 }];
      settings = { hooks: { UserPromptSubmit: [{ hooks: cmd('working') }], PreToolUse: [{ matcher: '*', hooks: cmd('pre') }], PostToolUse: [{ matcher: '*', hooks: cmd('post') }], Notification: [{ hooks: cmd('notify') }], Stop: [{ hooks: cmd('done') }] } };
    } else {
      const post = (timeout, matcher) => [{ ...(matcher ? { matcher } : {}), hooks: [{ type: 'http', url: url('claude'), timeout }] }];
      settings = {
        hooks: {
          UserPromptSubmit: post(5), PreToolUse: post(5, '*'), PostToolUse: post(5, '*'), PostToolUseFailure: post(5, '*'),
          PermissionRequest: post(HOLD_SECONDS, '*'), Notification: post(5), Stop: post(5), StopFailure: post(5), Interrupt: post(5), SessionEnd: post(2),
        },
      };
      // curl ships with Windows. It sends Claude's JSON here and prints nothing back.
      const curl = (p) => ({ type: 'command', command: `curl.exe -s -m 2 --data-binary "@-" "${url(p)}"` });
      // /clear, /resume and /branch move the tab to another conversation. Hear of it at once, not at the next
      // prompt: Tando may be closed before that. Claude Code doesn't run HTTP hooks for this event.
      settings.hooks.SessionStart = [{ matcher: 'clear|resume|fork', hooks: [{ ...curl('claude'), timeout: 5 }] }];
      if (!ownStatusLine(cwd)) settings.statusLine = curl('statusline');
    }
    const file = path.join(dir, `${tab}.json`);
    fs.writeFileSync(file, JSON.stringify(settings, null, 2));
    return file;
  }
  function forget(tab) {
    clear(tab);
    for (const k of before.keys()) if (k.startsWith(tab + '\0')) before.delete(k);
    fs.rmSync(path.join(dir, `${tab}.json`), { force: true });
  }

  return {
    start, close: () => { server?.close(); server?.closeAllConnections(); }, checkVersion, settingsFor, forget, clear, answer, typed,
    env: (tab) => (legacy ? { META_HOOK_URL: `${base}/hook?k=${secret}`, META_TAB: tab } : { META_TAB: tab }),
    request: (tab) => { const r = first(tab); return r ? view(tab, r) : null; },
    isLegacy: () => legacy,
  };
}

module.exports = { createBridge, newer };
