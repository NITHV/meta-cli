// Queue: tasks run one after another, unattended, each through `meta run` in its own git
// worktree, so nothing touches your files until you Apply. It can start now, at a set time, or
// when your 5-hour limit resets, and it waits out a limit it runs into instead of failing.
'use strict';
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn, execFile } = require('node:child_process');
const ollama = require('./ollama');
const { tryGit, nul } = require('./git');

const LIMIT_RE = /\b(usage|session|weekly|5-hour|rate)[ -]limit\b|limit (reached|will reset)/i;
const GRACE = 60_000; // start a minute after the reset, not on the dot

/** "02:30" -> the next time the clock shows it. */
function nextAt(hhmm, now = Date.now()) {
  const m = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(String(hhmm || '').trim());
  if (!m) return null;
  const d = new Date(now);
  d.setHours(Number(m[1]), Number(m[2]), 0, 0);
  if (d.getTime() <= now) d.setDate(d.getDate() + 1);
  return d.getTime();
}
/** The window that is actually used up decides when it makes sense to go on. */
function resumeTime(limits, now = Date.now()) {
  const full = Object.values(limits).filter((l) => l.used >= 95 && l.resetsAt > now).map((l) => l.resetsAt);
  const at = full.length ? Math.max(...full) : limits.five_hour?.resetsAt;
  return at > now ? at + GRACE : null;
}

function init(ctx) {
  const { ipcMain, send } = ctx;
  const META = path.join(ctx.appDir, '..', 'bin', 'meta.js');
  let proc = null;
  let stopping = false;
  let awake = null; // powerSaveBlocker id: a sleeping laptop runs no tasks

  const items = () => (ctx.state.queue ??= []);
  const view = () => ({ items: items(), startAt: ctx.state.queueStart || null });
  function changed() {
    ctx.saveState();
    const want = !!proc || !!ctx.state.queueStart;
    const { powerSaveBlocker } = require('electron');
    if (want && awake === null) awake = powerSaveBlocker.start('prevent-app-suspension');
    else if (!want && awake !== null) { powerSaveBlocker.stop(awake); awake = null; }
    send('queue:update', view());
  }

  // Electron is a Node.js too, so running the CLI needs no separate Node install.
  const nodeEnv = (extra) => ({ ...ctx.cleanEnv(), ...extra, ELECTRON_RUN_AS_NODE: '1' });
  const meta = (args, cwd) => new Promise((resolve, reject) => {
    execFile(process.execPath, [META, ...args], { cwd, env: nodeEnv(), encoding: 'utf8', windowsHide: true, timeout: 120_000 }, (err, out, stderr) => (err ? reject(new Error(String(stderr || err.message).trim().split('\n').slice(-3).join('\n'))) : resolve(out)));
  });

  /** Remove a run's worktree and branch. A run that was killed still counts as "running" for `meta`, so git does it. */
  async function discardRun(item) {
    try { await meta(['discard', item.runId], item.project); } catch {
      await tryGit(item.project, ['worktree', 'remove', '--force', path.join('.meta', 'worktrees', item.runId)]);
      await tryGit(item.project, ['branch', '-D', `meta/${item.runId}`]);
    }
  }

  function next() {
    if (proc || stopping) return;
    const item = items().find((q) => q.status === 'pending');
    if (!item) return changed();
    Object.assign(item, { status: 'running', startedAt: Date.now(), endedAt: 0, log: [], summary: '' });
    if (!ollama.isOllama(item.model)) { run(item); return changed(); }
    proc = 'starting'; // holds the slot while Ollama wakes up
    changed();
    ollama.ensureRunning().then(() => run(item), (e) => {
      proc = null;
      Object.assign(item, { status: 'failed', summary: e.message, endedAt: Date.now() });
      next();
    });
  }

  function run(item) {
    const oss = ollama.isOllama(item.model);
    const agent = item.model ? `claude:${oss ? ollama.nameOf(item.model) : item.model}` : 'claude';
    const args = [META, 'run', item.task, '-a', agent, '--json', ...(item.yolo ? ['--yolo'] : [])];
    let buf = '', err = '';
    proc = spawn(process.execPath, args, { cwd: item.project, env: nodeEnv(oss ? ollama.env(item.model) : {}), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    proc.stdout.on('data', (d) => {
      buf += d;
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        let ev;
        try { ev = JSON.parse(line); } catch { continue; }
        if (ev.kind === 'meta') { item.runId = ev.run; item.base = ev.base; }
        else if (ev.kind === 'tool') item.log.push(`→ ${ev.name} ${String(ev.detail || '').slice(0, 80)}`);
        else if (ev.kind === 'done') item.summary = String(ev.summary || '').slice(0, 2000);
        if (item.log.length > 40) item.log = item.log.slice(-40);
        send('queue:update', view());
      }
    });
    proc.stderr.on('data', (d) => { err = (err + d).slice(-4000); });
    proc.on('error', (e) => { err += e.message; });
    proc.on('close', (code) => finish(item, code, err));
  }

  async function finish(item, code, err) {
    item.endedAt = Date.now();
    item.status = stopping ? 'cancelled' : code === 0 ? 'done' : 'failed';
    if (item.status === 'failed' && !item.summary) item.summary = err.trim().split('\n').slice(-3).join('\n') || `exit ${code}`;
    if (item.runId && item.base) {
      item.files = nul(await tryGit(item.project, ['diff', '--name-only', '-z', item.base, `meta/${item.runId}`]));
    }
    proc = null;
    const wait = item.status === 'failed' && !item.files?.length && LIMIT_RE.test(item.summary) ? resumeTime(ctx.limits()) : null;
    if (wait) {
      // Out of quota, not a bad task: put it back and carry on when the limit resets.
      if (item.runId) await discardRun(item);
      Object.assign(item, { status: 'pending', runId: undefined, base: undefined, summary: 'Hit your usage limit. Runs again after it resets.' });
      ctx.state.queueStart = wait;
      stopping = false;
      return changed();
    }
    if (ctx.Notification.isSupported()) new ctx.Notification({ title: `Queue: ${item.status}`, body: item.task.slice(0, 100), silent: true }).show();
    stopping = false;
    changed();
    if (item.status !== 'cancelled') next();
  }

  // One slow tick instead of a long timer: timers drift when a laptop sleeps, the clock doesn't.
  setInterval(() => {
    const at = ctx.state.queueStart;
    if (!at || Date.now() < at) return;
    ctx.state.queueStart = null;
    stopping = false;
    next();
  }, 15_000).unref();

  const find = (id) => items().find((x) => x.id === id);
  ipcMain.handle('queue:list', () => view());
  ipcMain.handle('ollama:models', async () => {
    try { await ollama.ensureRunning(); } catch { /* listModels reports it isn't running */ }
    return ollama.listModels();
  });
  ipcMain.handle('queue:add', async (_e, { task, model = '', yolo = false }) => {
    const project = ctx.state.project;
    if (!project) throw new Error('open a folder first');
    if (!String(task || '').trim()) throw new Error('write a task first');
    if (!(await tryGit(project, ['rev-parse', '--verify', '-q', 'HEAD']))) throw new Error('the queue needs a git repository with at least one commit');
    items().push({ id: crypto.randomUUID(), project, task: String(task).trim(), model: /^[\w.:-]*$/.test(model) ? model : '', yolo: !!yolo, status: 'pending', createdAt: Date.now() });
    changed();
    return view();
  });
  ipcMain.handle('queue:remove', (_e, id) => {
    if (find(id)?.status === 'running') throw new Error('stop the queue first');
    ctx.state.queue = items().filter((x) => x.id !== id);
    changed();
    return view();
  });
  ipcMain.handle('queue:start', () => { ctx.state.queueStart = null; stopping = false; next(); return true; });
  /** when: { time: "02:30" } | { reset: true } | null to cancel */
  ipcMain.handle('queue:schedule', (_e, when) => {
    let at = null;
    if (when?.reset) {
      at = ctx.limits().five_hour?.resetsAt;
      if (!at) throw new Error('Tando doesn\'t know your reset time yet. It arrives with the first reply in any Claude tab.');
      at += GRACE;
    } else if (when) {
      at = nextAt(when.time);
      if (!at) throw new Error('write the time as 02:30');
    }
    ctx.state.queueStart = at;
    changed();
    return view();
  });
  ipcMain.handle('queue:stop', () => {
    if (!proc?.pid) return true;
    stopping = true;
    // The whole tree: killing only the wrapper would leave Claude working, unseen.
    execFile('taskkill.exe', ['/PID', String(proc.pid), '/T', '/F'], { windowsHide: true }, () => {});
    return true;
  });
  ipcMain.handle('queue:diff', async (_e, id) => {
    const q = find(id);
    if (!q?.runId || !q.base) throw new Error('no result to show');
    const show = (rev, f) => tryGit(q.project, ['show', `${rev}:${f}`]);
    return Promise.all((q.files || []).map(async (f) => ({ path: f, before: await show(q.base, f), after: await show(`meta/${q.runId}`, f) })));
  });
  ipcMain.handle('queue:apply', async (_e, id) => {
    const q = find(id);
    if (!q?.runId) throw new Error('no result to apply');
    await meta(['apply', q.runId], q.project);
    q.status = 'applied';
    changed();
    return true;
  });
  ipcMain.handle('queue:discard', async (_e, id) => {
    const q = find(id);
    if (q?.runId) await discardRun(q);
    if (q) q.status = 'discarded';
    changed();
    return true;
  });
}

module.exports = { init, nextAt, resumeTime, LIMIT_RE };
