// Tando main process: owns the window, every terminal session (node-pty),
// the project file list + watcher, Markdown rendering, Claude status hooks
// and the token tracker. The window only renders what this sends it.
'use strict';
const { app, BrowserWindow, ipcMain, dialog, protocol, net, shell, clipboard, Notification } = require('electron');
// Chromium stops drawing a window it believes is covered; a window that opens behind another
// app then stays blank until it is moved. Tando is one long-lived window, so turn that off.
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const crypto = require('node:crypto');
const { execFileSync, execFile } = require('node:child_process');
const { pathToFileURL } = require('node:url');
const pty = require('@lydell/node-pty');
const MarkdownIt = require('markdown-it');
const ollama = require('./lib/ollama');
const { tryGit, git, nul } = require('./lib/git');
const { createBridge } = require('./lib/bridge');
const { createSnapshots } = require('./lib/snapshots');
const { createUsage, createLimits } = require('./lib/usage');
const { atTrustPrompt } = require('./lib/requests');

const APP_DIR = __dirname;
let win = null;

// ---------------------------------------------------------------- identity
// Windows names a toast after the Start-menu shortcut whose AppUserModelID matches the app's.
// Without one it shows "Electron". The installer (electron-builder, same appId) makes that
// shortcut; a run from source makes its own below.
const APP_ID = 'com.nithv.tando';
app.setName('Tando');
const THROWAWAY = app.commandLine.hasSwitch('user-data-dir'); // a separate profile, for tests and screenshots
// Settings live in %APPDATA%\Tando. Older builds used %APPDATA%\meta-ide: move it over once.
{
  const appData = app.getPath('appData');
  const dir = path.join(appData, 'Tando');
  const old = path.join(appData, 'meta-ide');
  let use = dir;
  if (THROWAWAY) use = app.getPath('userData');
  else if (!fs.existsSync(dir) && fs.existsSync(old)) {
    try { fs.renameSync(old, dir); } catch { use = old; } // locked by a running old build: keep using it
  }
  app.setPath('userData', use);
}
// One window per user: a second launch focuses the first (two hook servers would fight).
if (!app.requestSingleInstanceLock()) { app.quit(); process.exit(0); }

function registerStartMenuShortcut() {
  if (process.platform !== 'win32' || app.isPackaged || THROWAWAY) return;
  const link = {
    target: process.execPath,
    args: `"${APP_DIR}"`,
    cwd: APP_DIR,
    description: 'Tando: coding-agent sessions side by side',
    icon: path.join(APP_DIR, 'renderer', 'icon.ico'),
    iconIndex: 0,
    appUserModelId: APP_ID,
  };
  const startMenu = path.join(app.getPath('appData'), 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Tando.lnk');
  const desktop = path.join(app.getPath('desktop'), 'Tando.lnk');
  try { shell.writeShortcutLink(startMenu, fs.existsSync(startMenu) ? 'update' : 'create', link); } catch { /* no Start menu: toasts say "Electron" */ }
  // A Desktop shortcut from install-shortcuts.ps1 gets the same ID, so the taskbar groups it as Tando.
  try { if (fs.existsSync(desktop)) shell.writeShortcutLink(desktop, 'update', link); } catch { /* leave it */ }
}
// Feature modules subscribe here ('start', 'status') and can add Claude CLI arguments.
const bus = new (require('node:events'))();
const claudeArgHooks = []; // (session) => string[]

// ---------------------------------------------------------------- state

const STATE_FILE = () => path.join(app.getPath('userData'), 'state.json');
let state = { recent: [], project: null, sessions: [], active: {} };

function loadState() {
  let raw = null;
  try { raw = fs.readFileSync(STATE_FILE(), 'utf8'); } catch { /* first run */ }
  if (raw != null) {
    try {
      state = { ...state, ...JSON.parse(raw.replace(/^﻿/, '')) }; // tolerate a BOM from editors/PowerShell
    } catch {
      // Never silently replace a file we couldn't read: keep a copy for recovery.
      fs.copyFileSync(STATE_FILE(), STATE_FILE().replace(/\.json$/, `.unreadable-${Date.now()}.json`));
    }
  }
  state.recent = state.recent.filter((p) => fs.existsSync(p));
  for (const q of state.queue ?? []) if (q.status === 'running') { q.status = 'failed'; q.summary = 'interrupted: the app was closed'; }
  if (state.project && !fs.existsSync(state.project)) state.project = null;
}
let saveTimer;
function saveState() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    fs.mkdirSync(path.dirname(STATE_FILE()), { recursive: true });
    // Atomic save: write a temp file, then rename over the old one, so a crash mid-write
    // can't leave a half-written state file.
    const tmp = STATE_FILE() + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
    fs.renameSync(tmp, STATE_FILE());
  }, 200);
}
/** Where a session's process runs: its own git worktree when isolated, else the project. */
const workDir = (s) => s.cwd || s.project;
const send = (channel, data) => { if (win && !win.isDestroyed()) win.webContents.send(channel, data); };
const publicSession = (s) => {
  const l = live.get(s.id);
  return { id: s.id, project: s.project, name: s.name, kind: s.kind, claudeId: s.claudeId, model: s.model || '', createdAt: s.createdAt,
    meta: l?.meta || null, request: l ? bridge.request(s.id) : null, message: l?.message || '', since: l?.since || 0,
    isolated: s.isolated ? { branch: s.isolated.branch } : null, asleep: !l && !!s.asleep, remote: !!s.remote, keepAwake: !!s.keepAwake,
    running: !!l, status: l ? l.status : 'paused' };
};

/** Environment for child processes, without the marks that would make Claude think it's a nested child. */
function cleanEnv() {
  const env = { ...process.env };
  for (const k of ['CLAUDECODE', 'CLAUDE_CODE_CHILD_SESSION', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_SSE_PORT', 'ELECTRON_RUN_AS_NODE', 'META_HOOK_URL', 'META_TAB']) delete env[k];
  return env;
}

// ---------------------------------------------------------------- Claude Code bridge
// lib/bridge.js gives each Claude tab its own hooks and status line, and holds its permission
// requests. Here: what those events mean for a tab's status, its name and the plan limits.

const settings = () => ({ sleepMinutes: 30, sound: true, notify: true, fontSize: 13, autoName: true, trackShell: true, updateCheck: true, phoneAuto: false, keepRemote: true, ...(state.settings || {}) });

const bridge = createBridge({
  userData: app.getPath('userData'),
  appDir: APP_DIR,
  cleanEnv,
  isLive: (tab) => live.has(tab),
  outputOf: (tab) => live.get(tab)?.buffer || '',
  rootOf: (tab) => { const s = state.sessions.find((x) => x.id === tab); return s ? workDir(s) : ''; },
  statusOf: (tab) => live.get(tab)?.status || 'paused',
  setStatus,
  trackChange,
  shellBefore,
  shellAfter,
  onMeta,
  onConversation,
  onLimits: (tab, l) => { if (!ollama.isOllama(state.sessions.find((s) => s.id === tab)?.model)) limits.update(l); },
  onError: logError,
});

let limits = createLimits(null, () => {}); // replaced once the saved state is loaded

/** Model, context and title, as Claude Code reports them. */
function onMeta(tab, m) {
  const l = live.get(tab);
  const s = state.sessions.find((x) => x.id === tab);
  if (!l || !s) return;
  const known = Object.fromEntries(Object.entries(m).filter(([, v]) => v !== '' && v !== undefined));
  const next = { ...l.meta, ...known };
  if (JSON.stringify(next) !== JSON.stringify(l.meta)) { l.meta = next; send('session:meta', { id: tab, meta: next }); }
  // Claude titles a conversation after its first prompt. Use that until the user picks a name.
  if (m.title && s.autoName && settings().autoName && m.title.slice(0, 40) !== s.name) {
    s.name = m.title.slice(0, 40);
    saveState();
    send('session:renamed', { id: tab, name: s.name });
  }
}

/** /clear starts a new conversation in the same tab. Follow it, or resuming the tab would bring back the old one. */
function onConversation(tab, claudeId) {
  const s = state.sessions.find((x) => x.id === tab);
  if (!s || s.claudeId === claudeId || !/^[0-9a-f-]{36}$/i.test(claudeId)) return;
  s.claudeId = claudeId;
  saveState();
  send('session:conversation', { id: tab, claudeId });
}

/** Keys sent to a session, from the window or the phone. */
function typedInto(id, data) {
  const l = live.get(id);
  if (!l) return;
  l.lastActive = Date.now();
  l.proc.write(data);
  bridge.typed(id, data);
  if (l.atGate && /^([1-9]|\r|\x1b)$/.test(data)) { l.atGate = false; setStatus(id, 'idle'); } // asked again below if that didn't answer it
}
/** Claude's "trust this folder?" comes before any hook runs, so this one question is read off the screen. */
function watchGate(id, l) {
  if (l.status !== 'idle' || l.atGate || l.started || !atTrustPrompt(l.buffer)) return;
  l.atGate = true;
  setStatus(id, 'needs', { message: 'Asks if you trust this folder' });
}

const NOTIFY_GAP = 1500; // the same tab flipping quickly must not fire a burst of toasts
function setStatus(id, status, { message = '', request = null } = {}) {
  const l = live.get(id);
  if (!l || (l.status === status && l.message === message && (l.requestId || null) === (request?.id || null))) return;
  const wasNeeding = l.status === 'needs';
  if (status === 'working' || status === 'done') l.started = true; // hooks are running: past the trust question
  if (l.status !== status) l.since = Date.now();
  Object.assign(l, { status, message, requestId: request?.id || null });
  send('session:status', { id, status, message, request, since: l.since });
  const s = state.sessions.find((x) => x.id === id);
  if (!s) return;
  bus.emit('status', { session: s, status, message, request });
  const watching = win && win.isFocused() && state.active[s.project] === id && state.project === s.project;
  if (watching || !settings().notify || (status !== 'needs' && status !== 'done') || !Notification.isSupported()) return;
  if (status === 'needs' && wasNeeding && Date.now() - (l.toastAt || 0) < NOTIFY_GAP) return;
  l.toastAt = Date.now();
  const n = new Notification({
    title: status === 'needs' ? `${s.name} needs you` : `${s.name} is done`,
    body: message || path.basename(s.project),
    silent: status === 'done',
    icon: path.join(APP_DIR, 'renderer', 'icon.png'),
  });
  n.on('click', () => { if (!win) return; win.show(); win.focus(); send('session:focus', id); });
  n.show();
}

ipcMain.handle('request:answer', (_e, id, reqId, answer) => bridge.answer(id, reqId, answer || {}));
ipcMain.handle('limits:get', () => limits.view());

// ---------------------------------------------------------------- per-session changes
// Before Claude's first edit to a file in a session, keep a copy of the file. The diff
// is that copy vs. the file now. Edit tools name their file; for shell commands Tando compares
// a picture of the project from before and after the command (lib/snapshots.js).

const MAX_SNAPSHOT = 2 * 1024 * 1024;
const changes = new Map(); // tab id -> Map(rel -> { before: string|null, at })
const timelines = new Map(); // tab id -> [{ id, at, file, tool, before, after }] one entry per edit
const pendingBefore = new Map(); // `${tab}\0${file}` -> content just before the current edit
const MAX_EVENTS = 300;
const CHANGES_DIR = () => path.join(app.getPath('userData'), 'changes');

function loadChangeFile(tab) {
  let raw = {};
  try { raw = JSON.parse(fs.readFileSync(path.join(CHANGES_DIR(), `${tab}.json`), 'utf8')); } catch { /* none yet */ }
  // v1 files were a plain { path: change } object; v2 is { files, events }.
  const isV2 = raw && raw.files && Array.isArray(raw.events);
  changes.set(tab, new Map(Object.entries(isV2 ? raw.files : raw)));
  timelines.set(tab, isV2 ? raw.events : []);
}
function changesFor(tab) {
  if (!changes.has(tab)) loadChangeFile(tab);
  return changes.get(tab);
}
function timelineFor(tab) {
  if (!timelines.has(tab)) loadChangeFile(tab);
  return timelines.get(tab);
}
const persistTimers = new Map();
function persistChanges(tab) {
  clearTimeout(persistTimers.get(tab));
  persistTimers.set(tab, setTimeout(() => {
    fs.mkdirSync(CHANGES_DIR(), { recursive: true });
    fs.writeFileSync(path.join(CHANGES_DIR(), `${tab}.json`), JSON.stringify({ files: Object.fromEntries(changesFor(tab)), events: timelineFor(tab) }));
  }, 500));
}

function readSnapshot(abs) {
  try { return fs.statSync(abs).size <= MAX_SNAPSHOT ? fs.readFileSync(abs, 'utf8') : undefined; } catch { return null; }
}

function trackChange(tab, file, event, tool) {
  const s = state.sessions.find((x) => x.id === tab);
  if (!s) return;
  const abs = path.resolve(workDir(s), file);
  const rel = path.relative(workDir(s), abs);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return; // outside the project
  const key = rel.split(path.sep).join('/');
  const m = changesFor(tab);
  const pk = `${tab}\0${key}`;
  if (event === 'pre') {
    const before = readSnapshot(abs);
    if (before === undefined) return; // too large to keep
    if (!m.has(key)) m.set(key, { before, at: Date.now() }); // session baseline: first edit only
    pendingBefore.set(pk, before); // this edit's own "before", for the timeline
    persistChanges(tab);
  } else if (event === 'post' && pendingBefore.has(pk)) {
    const before = pendingBefore.get(pk);
    pendingBefore.delete(pk);
    const after = readSnapshot(abs);
    if (after !== undefined && after !== before) {
      addToTimeline(tab, { file: key, tool, before, after });
      persistChanges(tab);
    }
  }
  if (m.has(key)) { m.get(key).at = Date.now(); send('changes:update', { id: tab }); }
}

let snapshots = null;
const shellTracking = (s) => settings().trackShell && s?.kind === 'claude';

/** Before a shell command. Claude waits for this, so give up rather than hold it for long. */
function shellBefore(tab) {
  const s = state.sessions.find((x) => x.id === tab);
  if (!shellTracking(s)) return null;
  snapshots ??= createSnapshots(path.join(app.getPath('userData'), 'snapshots'));
  const at = Date.now();
  const picture = snapshots.take(workDir(s)).then((p) => (p ? { ...p, at } : null));
  return Promise.race([picture, new Promise((r) => { setTimeout(r, 3000, null); })]);
}

async function shellAfter(tab, before, command) {
  const s = state.sessions.find((x) => x.id === tab);
  if (!s) return;
  const root = workDir(s);
  const list = await snapshots.compare(root, before, await snapshots.take(root));
  // Files another session (or you, in the editor) changed meanwhile are not this command's doing.
  const others = new Set(state.sessions.filter((o) => o.id !== tab && workDir(o) === root)
    .flatMap((o) => timelineFor(o.id).filter((ev) => ev.at >= before.at).map((ev) => ev.file)));
  for (const [file, at] of editedHere) if (at >= before.at) others.add(file);
  const m = changesFor(tab);
  let n = 0;
  for (const c of list) {
    if (others.has(c.file) || c.file.split('/').some((p) => IGNORE.has(p))) continue;
    if (!m.has(c.file)) m.set(c.file, { before: c.before, at: Date.now() });
    m.get(c.file).at = Date.now();
    addToTimeline(tab, { file: c.file, tool: 'Shell', command: command.replace(/\s+/g, ' ').trim().slice(0, 200), before: c.before, after: c.after });
    n++;
  }
  if (n) { persistChanges(tab); send('changes:update', { id: tab }); }
}
const editedHere = new Map(); // file saved in Tando's own editor -> when

function addToTimeline(tab, ev) {
  const tl = timelineFor(tab);
  tl.push({ id: crypto.randomUUID(), at: Date.now(), ...ev });
  if (tl.length > MAX_EVENTS) tl.splice(0, tl.length - MAX_EVENTS);
}

ipcMain.handle('timeline:list', (_e, tab) =>
  timelineFor(tab).map(({ id, at, file, tool, command, before, after }) => ({ id, at, file, tool, command, created: before === null, deleted: after === null })));

ipcMain.handle('timeline:diff', (_e, tab, eventId) => {
  const ev = timelineFor(tab).find((x) => x.id === eventId);
  if (!ev) throw new Error('that edit is no longer in the timeline');
  return { file: ev.file, before: ev.before ?? '', after: ev.after ?? '' };
});

/** Put every file back to how it was right after `eventId`, undoing all later edits. */
ipcMain.handle('timeline:undoTo', (_e, tab, eventId) => {
  const s = state.sessions.find((x) => x.id === tab);
  const tl = timelineFor(tab);
  const i = eventId === 'start' ? -1 : tl.findIndex((x) => x.id === eventId);
  if (!s || (i < 0 && eventId !== 'start')) throw new Error('that edit is no longer in the timeline');
  const later = tl.slice(i + 1);
  const restore = new Map(); // file -> content from before its earliest later edit
  for (const ev of later) if (!restore.has(ev.file)) restore.set(ev.file, ev.before);
  for (const [file, content] of restore) {
    const abs = inProjectOf(workDir(s), file);
    if (content === null) fs.rmSync(abs, { force: true });
    else { fs.mkdirSync(path.dirname(abs), { recursive: true }); fs.writeFileSync(abs, content); }
  }
  tl.splice(i + 1);
  persistChanges(tab);
  send('changes:update', { id: tab });
  return { files: restore.size, edits: later.length };
});

function readNow(project, rel) {
  try { return fs.readFileSync(path.join(project, rel), 'utf8'); } catch { return null; }
}

ipcMain.handle('changes:list', (_e, tab) => {
  const s = state.sessions.find((x) => x.id === tab);
  if (!s) return [];
  return [...changesFor(tab)].map(([p, c]) => {
    const now = readNow(workDir(s), p);
    const kind = c.before === null ? (now === null ? 'gone' : 'new') : now === null ? 'deleted' : now === c.before ? 'same' : 'edited';
    return { path: p, kind, at: c.at };
  }).filter((c) => c.kind !== 'same' && c.kind !== 'gone').sort((a, b) => b.at - a.at);
});

ipcMain.handle('changes:diff', (_e, tab, rel) => {
  const s = state.sessions.find((x) => x.id === tab);
  const c = s && changesFor(tab).get(rel);
  if (!c) throw new Error('no change recorded for that file');
  return { before: c.before ?? '', after: readNow(workDir(s), rel) ?? '' };
});

ipcMain.handle('changes:revert', (_e, tab, rel) => {
  const s = state.sessions.find((x) => x.id === tab);
  const c = s && changesFor(tab).get(rel);
  if (!c) throw new Error('no change recorded for that file');
  const abs = inProjectOf(workDir(s), rel);
  if (c.before === null) fs.rmSync(abs, { force: true });
  else { fs.mkdirSync(path.dirname(abs), { recursive: true }); fs.writeFileSync(abs, c.before); }
  changesFor(tab).delete(rel);
  // Those edits are undone, so they leave the timeline too.
  const tl = timelineFor(tab);
  for (let i = tl.length - 1; i >= 0; i--) if (tl[i].file === rel) tl.splice(i, 1);
  persistChanges(tab);
  return true;
});

function inProjectOf(project, rel) {
  const abs = path.resolve(project, rel);
  const r = path.relative(project, abs);
  if (!r || r.startsWith('..') || path.isAbsolute(r)) throw new Error('path outside the project');
  return abs;
}

// ---------------------------------------------------------------- handoff
// "Continue in a new tab": a fresh Claude session (small context) that starts with the
// tail of the old conversation, read locally from Claude's transcript.

function transcriptFile(claudeId) {
  const base = path.join(os.homedir(), '.claude', 'projects');
  try {
    for (const d of fs.readdirSync(base)) {
      const f = path.join(base, d, `${claudeId}.jsonl`);
      if (fs.existsSync(f)) return f;
    }
  } catch { /* no projects dir */ }
  return null;
}

function conversationTail(claudeId, maxChars = 6000) {
  const f = transcriptFile(claudeId);
  if (!f) return '';
  const lines = fs.readFileSync(f, 'utf8').split('\n');
  const turns = [];
  for (const line of lines) {
    if (!line.includes('"message"')) continue;
    let o;
    try { o = JSON.parse(line); } catch { continue; }
    if (o.isSidechain || (o.type !== 'user' && o.type !== 'assistant')) continue;
    const c = o.message?.content;
    const text = typeof c === 'string' ? c
      : Array.isArray(c) ? c.filter((p) => p.type === 'text').map((p) => p.text).join('\n') : '';
    if (!text.trim() || text.startsWith('<')) continue; // skip tool results and system notes
    turns.push(`${o.type === 'user' ? 'Me' : 'Claude'}: ${text.trim().slice(0, 700)}`);
  }
  let out = '';
  for (let i = turns.length - 1; i >= 0; i--) {
    if (out.length + turns[i].length > maxChars) break;
    out = turns[i] + '\n\n' + out;
  }
  return out.trim();
}

ipcMain.handle('session:handoff', (_e, id, cols = 120, rows = 32) => {
  const old = state.sessions.find((x) => x.id === id);
  if (!old || old.kind !== 'claude') throw new Error('pick a Claude session');
  const tail = conversationTail(old.claudeId);
  if (!tail) throw new Error('that session has no conversation to continue yet');
  const prompt = `This continues an earlier session ("${old.name}"). The end of that conversation:\n\n${tail}\n\n` +
    'Pick up where it left off. First, in two or three lines, say what you think the current state is, then wait for me.';
  const s = { id: crypto.randomUUID(), project: old.project, kind: 'claude', name: `${old.name} (cont.)`.slice(0, 40), claudeId: crypto.randomUUID(), model: old.model || '', createdAt: Date.now() };
  state.sessions.push(s);
  state.active[s.project] = s.id;
  saveState();
  spawnSession(s, cols, rows, prompt);
  return publicSession(s);
});

/** Open a past conversation (found by search) as a tab: claude --resume <id>. */
ipcMain.handle('session:resumeChat', (_e, claudeId, title, cols = 120, rows = 32) => {
  if (!state.project || !/^[0-9a-f-]{36}$/i.test(claudeId)) throw new Error('bad conversation id');
  const existing = state.sessions.find((s) => s.claudeId === claudeId);
  if (existing) return publicSession(existing);
  const s = { id: crypto.randomUUID(), project: state.project, kind: 'claude', name: String(title || 'resumed').slice(0, 40), claudeId, model: '', createdAt: Date.now() };
  state.sessions.push(s);
  state.active[s.project] = s.id;
  saveState();
  spawnSession(s, cols, rows);
  return publicSession(s);
});

// ---------------------------------------------------------------- prompt snippets

const DEFAULT_SNIPPETS = [
  { id: 'review', name: 'Review my changes', text: 'Review the uncommitted changes in this repo. List real bugs first, then risky spots. Be brief.' },
  { id: 'tests', name: 'Write tests', text: 'Write tests for the code I just changed. Match the existing test style and run them.' },
  { id: 'explain', name: 'Explain this file', text: 'Explain what this file does, how it fits in the project, and anything surprising: ' },
  { id: 'plan', name: 'Plan first', text: 'Before changing anything, write a short plan in PLAN.md and wait for my OK.' },
  { id: 'commit', name: 'Commit', text: 'Commit the current changes with a clear message. Show me the message first.' },
];
ipcMain.handle('snippets:get', () => (state.snippets ??= DEFAULT_SNIPPETS));
ipcMain.handle('snippets:set', (_e, list) => {
  if (!Array.isArray(list)) throw new Error('bad snippets');
  state.snippets = list.filter((s) => s && typeof s.name === 'string' && typeof s.text === 'string')
    .slice(0, 100).map((s) => ({ id: String(s.id || crypto.randomUUID()), name: s.name.slice(0, 60), text: s.text.slice(0, 8000) }));
  saveState();
  return state.snippets;
});

// ---------------------------------------------------------------- terminal sessions

const live = new Map(); // id -> { proc, buffer, status, pending, timer }
const MAX_BUFFER = 400_000; // chars of scrollback kept to replay after a window reload

function whichClaude() {
  try {
    const out = execFileSync('where.exe', ['claude'], { encoding: 'utf8' }).split(/\r?\n/).filter(Boolean);
    return out.find((p) => /\.exe$/i.test(p)) || out.find((p) => /\.cmd$/i.test(p)) || out[0];
  } catch { return null; }
}
let claudeExe = null;

/** Claude stores each conversation as ~/.claude/projects/<dir>/<sessionId>.jsonl */
function transcriptExists(claudeId) {
  const base = path.join(os.homedir(), '.claude', 'projects');
  try {
    return fs.readdirSync(base).some((d) => fs.existsSync(path.join(base, d, `${claudeId}.jsonl`)));
  } catch { return false; }
}

function spawnSession(s, cols, rows, prompt) {
  // The IDE is the host. If it was itself launched from inside a Claude session, the leftover markers
  // would make Claude turn off transcript saving, which breaks --resume and the token tracker.
  const env = { ...cleanEnv(), ...bridge.env(s.id), TERM: 'xterm-256color', COLORTERM: 'truecolor' };
  let file, args;
  if (s.kind === 'claude') {
    claudeExe ??= whichClaude();
    if (!claudeExe) claudeExe = whichClaude(); // installed while Tando was open
    if (!claudeExe) throw new Error('Claude Code isn\'t installed or isn\'t on PATH. Install it from claude.com/claude-code, then try again.');
    file = claudeExe;
    // No --name while the tab names itself: a given name would replace the title Claude writes.
    args = ['--settings', bridge.settingsFor(s.id, workDir(s)), ...(s.autoName ? [] : ['--name', s.name])];
    if (ollama.isOllama(s.model)) {
      Object.assign(env, ollama.env(s.model)); // open-source model via Ollama; Claude Code is still the agent
      args.push('--model', ollama.nameOf(s.model));
    } else if (s.model && /^[\w.:-]+$/.test(s.model)) args.push('--model', s.model); // this session only
    args.push(...(transcriptExists(s.claudeId) ? ['--resume', s.claudeId] : ['--session-id', s.claudeId]));
    for (const hook of claudeArgHooks) { try { args.push(...hook(s)); } catch { /* a module's problem must not block the session */ } }
    if (prompt) args.push(prompt);
  } else {
    file = 'powershell.exe';
    args = ['-NoLogo'];
  }
  const proc = pty.spawn(file, args, { name: 'xterm-256color', cols, rows, cwd: workDir(s), env, useConpty: true });
  const l = { proc, buffer: '', status: 'idle', message: '', meta: null, since: Date.now(), pending: '', timer: null, lastActive: Date.now() };
  live.set(s.id, l);
  l.cols = cols;
  l.rows = rows;
  proc.onData((d) => {
    l.lastActive = Date.now();
    if (bus.listenerCount('pty')) bus.emit('pty', s.id, d); // phone / share viewers
    l.buffer += d;
    if (l.buffer.length > MAX_BUFFER) l.buffer = l.buffer.slice(-MAX_BUFFER);
    if (s.kind === 'claude') watchGate(s.id, l);
    l.pending += d;
    // Batch output into ~60 fps frames: far fewer IPC messages than one per chunk.
    l.timer ??= setTimeout(() => { send('pty:data', { id: s.id, data: l.pending }); l.pending = ''; l.timer = null; }, 16);
  });
  proc.onExit(({ exitCode }) => {
    if (l.timer) { clearTimeout(l.timer); send('pty:data', { id: s.id, data: l.pending }); }
    const closed = live.get(s.id) !== l; // the tab itself is gone
    if (!closed) { live.delete(s.id); bridge.forget(s.id); }
    send('pty:exit', { id: s.id, exitCode, asleep: !!s.asleep });
    send('session:status', { id: s.id, status: 'paused' });
    if (!closed && !s.asleep) bus.emit('exit', { session: s, exitCode, cols: l.cols, rows: l.rows });
  });
  send('session:status', { id: s.id, status: 'idle' });
  bus.emit('start', s);
  return l;
}

ipcMain.handle('session:create', async (_e, { kind = 'claude', name, prompt, model = '', cols = 120, rows = 32 } = {}) => {
  if (!state.project) throw new Error('open a folder first');
  if (kind === 'claude' && ollama.isOllama(model)) await ollama.ensureRunning();
  const count = state.sessions.filter((x) => x.project === state.project && x.kind === kind).length;
  const s = {
    id: crypto.randomUUID(),
    project: state.project,
    kind,
    name: (name || (kind === 'claude' ? `claude ${count + 1}` : `shell ${count + 1}`)).slice(0, 40),
    autoName: kind === 'claude' && !name,
    claudeId: crypto.randomUUID(),
    model: kind === 'claude' && /^[\w.:-]*$/.test(model) ? model : '',
    createdAt: Date.now(),
  };
  state.sessions.push(s);
  state.active[s.project] = s.id;
  saveState();
  spawnSession(s, cols, rows, prompt);
  return publicSession(s);
});

/** Start a paused or sleeping session again, in the same conversation. Does nothing to one that runs. */
async function wakeSession(id, cols = 120, rows = 32) {
  const s = state.sessions.find((x) => x.id === id);
  if (!s) throw new Error('no such session');
  if (!live.get(id) && ollama.isOllama(s.model)) await ollama.ensureRunning();
  if (live.get(id)) return live.get(id);
  s.asleep = false;
  return spawnSession(s, cols, rows);
}

ipcMain.handle('session:attach', async (_e, id, cols, rows) => {
  const running = live.has(id);
  const l = await wakeSession(id, cols, rows); // paused tab: resume it now (idle tabs cost no RAM)
  if (running) try { l.proc.resize(cols, rows); } catch { /* exited */ }
  // The buffer already contains any output still waiting to be flushed: drop it so it isn't shown twice.
  if (l.timer) { clearTimeout(l.timer); l.timer = null; }
  l.pending = '';
  return { buffer: l.buffer, status: l.status, message: l.message, request: bridge.request(id), meta: l.meta, since: l.since };
});

ipcMain.on('session:write', (_e, id, data) => {
  typedInto(id, data);
});
ipcMain.on('session:resize', (_e, id, cols, rows) => {
  const l = live.get(id);
  if (!l || !(cols > 0 && rows > 0)) return;
  try { l.proc.resize(cols, rows); l.cols = cols; l.rows = rows; bus.emit('resize', id, cols, rows); } catch { /* exited */ }
});
ipcMain.on('session:active', (_e, id) => { if (state.project) { state.active[state.project] = id; saveState(); } });

ipcMain.handle('session:close', (_e, id) => {
  const l = live.get(id);
  if (l) { bridge.forget(id); try { l.proc.kill(); } catch { /* gone */ } live.delete(id); }
  state.sessions = state.sessions.filter((x) => x.id !== id);
  saveState();
  changes.delete(id);
  timelines.delete(id);
  clearTimeout(persistTimers.get(id)); // a late save would bring the file back
  persistTimers.delete(id);
  fs.rmSync(path.join(CHANGES_DIR(), `${id}.json`), { force: true });
  return true;
});

ipcMain.handle('session:rename', (_e, id, name) => {
  const s = state.sessions.find((x) => x.id === id);
  if (s && typeof name === 'string' && name.trim()) { s.name = name.trim().slice(0, 40); s.autoName = false; saveState(); }
  return s ? publicSession(s) : null;
});

// ---------------------------------------------------------------- projects + files

const IGNORE = new Set(['node_modules', '.git', '.meta', 'dist', 'build', 'out', '.next', '.venv', 'venv', '__pycache__', '.gradle', '.idea', 'target', 'coverage']);
let fileSet = new Set();
let watcher = null;

/** Project files, from git when it's a repo (respects .gitignore), else a plain walk. Async: this runs after every edit. */
async function listFiles(root) {
  try {
    const [all, gone] = await Promise.all([
      git(root, ['ls-files', '-co', '--exclude-standard', '-z']),
      git(root, ['ls-files', '-d', '-z']), // deleted but still in the index
    ]);
    const deleted = new Set(nul(gone));
    return [...new Set(nul(all))].filter((f) => !deleted.has(f) && !f.split('/').some((p) => IGNORE.has(p))).slice(0, 20000);
  } catch { /* not a repo */ }
  const files = [];
  const walk = async (dir, rel) => {
    for (const e of await fs.promises.readdir(dir, { withFileTypes: true }).catch(() => [])) {
      if (files.length >= 20000) return;
      if (IGNORE.has(e.name)) continue;
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) await walk(path.join(dir, e.name), r);
      else if (e.isFile()) files.push(r);
    }
  };
  await walk(root, '');
  return files;
}

let firstList = Promise.resolve(); // the window waits for this when a project opens
function watchProject(root) {
  watcher?.close();
  watcher = null;
  fileSet = new Set();
  firstList = listFiles(root).then((l) => { if (state.project === root) fileSet = new Set(l); });
  let changed = new Set();
  let timer = null;
  let busy = false;
  const flush = async () => {
    if (busy) { timer = setTimeout(flush, 300); return; }
    busy = true;
    const batch = changed;
    changed = new Set();
    try {
      const list = new Set(await listFiles(root));
      if (state.project !== root) return; // switched projects meanwhile
      const before = fileSet;
      fileSet = list;
      const touched = [...batch].filter((f) => list.has(f));
      const created = touched.filter((f) => !before.has(f));
      send('fs:changed', { files: [...list], touched, created });
      bus.emit('files', { root, touched });
    } finally { busy = false; }
  };
  try {
    watcher = fs.watch(root, { recursive: true }, (_ev, name) => {
      if (!name) return;
      const rel = name.split(path.sep).join('/');
      if (rel.split('/').some((p) => IGNORE.has(p))) return;
      changed.add(rel);
      clearTimeout(timer);
      timer = setTimeout(flush, 300); // an agent writing a file fires many events; send one update
    });
    watcher.on('error', () => {}); // the folder was removed or went offline
  } catch { watcher = null; }
}

function setProject(dir) {
  const abs = path.resolve(dir);
  if (!fs.statSync(abs).isDirectory()) throw new Error('not a folder');
  state.project = abs;
  state.recent = [abs, ...state.recent.filter((p) => p !== abs)].slice(0, 12);
  saveState();
  watchProject(abs);
}

/** Resolve a project-relative path, refusing anything outside the project. */
function inProject(rel) {
  if (!state.project || typeof rel !== 'string') throw new Error('no project');
  const abs = path.resolve(state.project, rel);
  const r = path.relative(state.project, abs);
  if (!r || r.startsWith('..') || path.isAbsolute(r)) throw new Error('path outside the project');
  return abs;
}

ipcMain.handle('state:get', () => ({
  project: state.project,
  recent: state.recent,
  sessions: state.sessions.map(publicSession),
  active: state.active,
  home: os.homedir(),
  limits: limits.view(),
  version: app.getVersion(),
}));

ipcMain.handle('project:pick', async () => {
  const r = await dialog.showOpenDialog(win, { properties: ['openDirectory'] });
  if (r.canceled || !r.filePaths[0]) return null;
  setProject(r.filePaths[0]);
  return state.project;
});
ipcMain.handle('project:set', (_e, dir) => { setProject(dir); return state.project; });
// What a new machine is missing. Claude runs the sessions; Git powers changes, isolated sessions
// and source control. Node.js only matters for a Claude Code too old for HTTP hooks.
ipcMain.handle('setup:check', async () => {
  const found = (exe) => new Promise((r) => { execFile('where.exe', [exe], { windowsHide: true }, (err) => r(!err)); });
  if (!claudeExe) claudeExe = whichClaude();
  return { claude: !!claudeExe, node: !bridge.isLegacy() || await found('node'), git: await found('git') };
});
ipcMain.handle('fs:list', async () => { await firstList; return state.project ? [...fileSet] : []; });
ipcMain.handle('fs:reveal', (_e, rel) => shell.showItemInFolder(inProject(rel)));

const md = new MarkdownIt({ html: false, linkify: true }); // html:false: raw HTML in .md is escaped, never run
const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
md.renderer.rules.fence = (tokens, i) => {
  const t = tokens[i];
  const lang = (t.info || '').trim().split(/\s+/)[0].toLowerCase();
  if (lang === 'mermaid') return `<div class="mermaid-src" data-src="${esc(t.content)}"></div>`;
  return `<div class="codeblock"><button class="copy" type="button">Copy</button><pre data-lang="${esc(lang)}"><code>${esc(t.content)}</code></pre></div>`;
};

function renderMarkdown(src) {
  // A BOM hides the first "# heading" from the parser, and with html:false an HTML comment
  // would show as literal text: drop both before rendering.
  const clean = src.replace(/^﻿/, '').replace(/<!--[\s\S]*?-->\n?/g, '');
  return md.render(clean)
    .replace(/<li>(<p>)?\[ \] /g, '<li class="task">$1<input type="checkbox" disabled> ')
    .replace(/<li>(<p>)?\[[xX]\] /g, '<li class="task">$1<input type="checkbox" checked disabled> ');
}

ipcMain.handle('fs:read', (_e, rel) => {
  const abs = inProject(rel);
  const st = fs.statSync(abs);
  if (st.size > 3 * 1024 * 1024) return { binary: true, size: st.size };
  const buf = fs.readFileSync(abs);
  if (buf.subarray(0, 8000).includes(0)) return { binary: true, size: st.size };
  const content = buf.toString('utf8');
  const isMd = /\.(md|markdown|mdx)$/i.test(rel);
  return { content, html: isMd ? renderMarkdown(content) : null, mtime: st.mtimeMs };
});

// ---------------------------------------------------------------- tokens and limits

const usage = createUsage({ onChange: (sum) => send('tokens:update', sum) });
ipcMain.handle('tokens:get', async () => { await usage.scan(); return usage.summary(); });
setInterval(() => { if (win && !win.isDestroyed() && win.isVisible()) usage.scan().catch(() => {}); }, 10_000).unref();

// ---------------------------------------------------------------- misc IPC

ipcMain.handle('clip:read', () => clipboard.readText());
ipcMain.handle('clip:write', (_e, t) => { clipboard.writeText(String(t)); return true; });
ipcMain.handle('open:external', (_e, url) => {
  if (/^https?:\/\//i.test(url)) return shell.openExternal(url);
  return false;
});

// ---------------------------------------------------------------- window

protocol.registerSchemesAsPrivileged([
  { scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } },
]);

function serveApp(req) {
  const u = new URL(req.url);
  if (u.host === 'project') {
    // Images referenced by Markdown files, from the open project only.
    try { return net.fetch(pathToFileURL(inProject(decodeURIComponent(u.pathname.slice(1)))).toString()); }
    catch { return new Response('forbidden', { status: 403 }); }
  }
  const file = path.normalize(path.join(APP_DIR, decodeURIComponent(u.pathname)));
  if (!file.startsWith(APP_DIR + path.sep)) return new Response('forbidden', { status: 403 });
  return noStore(net.fetch(pathToFileURL(file).toString()));
}

/** Local app files are tiny: never cache them, so a reload always shows the current code. */
async function noStore(pending) {
  const res = await pending;
  const headers = new Headers(res.headers);
  headers.set('cache-control', 'no-store');
  return new Response(res.body, { status: res.status, headers });
}

function createWindow() {
  // Set the native theme before the window exists: flipping it later re-draws the Mica layer
  // over the page until the next resize (seen as a blank window in light mode).
  const light = state?.settings?.theme === 'light';
  require('electron').nativeTheme.themeSource = light ? 'light' : 'dark';
  win = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 600, // half of a 1366 px laptop screen still fits (sidebar collapses to tiles)
    minHeight: 480,
    // Dark: transparent so Windows 11 Mica shows through the sidebar. Light: solid, because with
    // Mica in light mode the page stays hidden behind the material at launch.
    backgroundColor: light ? '#F7F6F8' : '#00000000',
    backgroundMaterial: light ? 'none' : 'mica',
    title: 'Tando',
    icon: path.join(APP_DIR, 'renderer', 'icon.png'),
    titleBarStyle: 'hidden',
    // 1px short so the toolbar's hairline runs under the buttons
    titleBarOverlay: light ? { color: '#F7F6F8', symbolColor: '#55535A', height: 45 } : { color: '#1B1A1E', symbolColor: '#B2B0B7', height: 45 },
    webPreferences: { preload: path.join(APP_DIR, 'preload.js'), contextIsolation: true, sandbox: true },
  });
  win.removeMenu();
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('before-input-event', (_e, input) => {
    if (input.type === 'keyDown' && input.key === 'F12') win.webContents.toggleDevTools();
  });
  win.loadURL('app://ide/renderer/index.html');
  win.on('closed', () => { win = null; });
}

// Safety net: an unexpected error in a feature must not freeze the app behind Electron's
// blocking error dialog (with every Claude tab stuck). Log it, tell the user, keep running.
function logError(err) {
  try {
    fs.appendFileSync(path.join(app.getPath('userData'), 'error.log'), `${new Date().toISOString()} ${err?.stack || err}\n`);
  } catch { /* nowhere to log */ }
}
for (const kind of ['uncaughtException', 'unhandledRejection']) {
  process.on(kind, (err) => { logError(err); send('app:error', String(err?.message || err).slice(0, 300)); });
}

app.whenReady().then(async () => {
  app.setAppUserModelId(APP_ID);
  registerStartMenuShortcut();
  loadState();
  limits = createLimits(state.limits, (view, saved) => { state.limits = saved; saveState(); send('limits:update', view); });
  claudeExe ??= whichClaude();
  await Promise.all([bridge.start(), bridge.checkVersion(claudeExe)]);
  protocol.handle('app', serveApp);
  const arg = process.argv.slice(app.isPackaged ? 1 : 2).find((a) => !a.startsWith('-') && fs.existsSync(a));
  if (arg) setProject(arg);
  else if (state.project) watchProject(state.project);
  createWindow();
});

// Feature modules get the pieces of the core they need.
const featureCtx = {
  get state() { return state; }, // loadState() replaces the object later, so read it live
  ipcMain, app, shell, clipboard, dialog, Notification, saveState, send, live, spawnSession, publicSession,
  wakeSession, typedInto, phoneSeen: 0,
  inProject, inProjectOf, cleanEnv, workDir, getWin: () => win, appDir: APP_DIR, transcriptFile, conversationTail,
  renderMarkdown, bus, claudeArgHooks, setProject, whichClaude: () => (claudeExe ??= whichClaude()),
  IGNORE, bridge, settings, files: () => fileSet, limits: () => limits.view(), noteEdit: (rel) => editedHere.set(rel, Date.now()),
};
for (const m of ['source', 'search', 'queue', 'updates']) require(`./lib/${m}`).init(featureCtx);
require('./lib/workspace').init(featureCtx);
require('./lib/content').init(featureCtx);
require('./lib/devtools').init(featureCtx);
require('./lib/remote').init(featureCtx);
require('./lib/keepalive').init(featureCtx);

app.on('second-instance', (_e, argv) => {
  if (!win) return;
  // `meta ide D:\other` while Tando is open: switch the open window to that folder.
  const arg = argv.slice(app.isPackaged ? 1 : 2).find((a) => !a.startsWith('-') && fs.existsSync(a));
  if (arg) { setProject(arg); send('project:opened', state.project); }
  if (win.isMinimized()) win.restore();
  win.show(); win.focus();
});

app.on('window-all-closed', () => {
  for (const l of live.values()) { try { l.proc.kill(); } catch { /* gone */ } }
  app.quit();
});