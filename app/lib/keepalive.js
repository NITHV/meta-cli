// Keeps the sessions you follow from another device reachable.
//
// Claude Code's /remote-control lives inside the claude process: stop the process and your phone
// loses the session. So a session with Remote Control on is never put to sleep, the PC doesn't doze
// off while one is open, and one that crashes is started again (it reconnects when it resumes).
// "Keep awake" in a tab's menu does the same for any session.
'use strict';
const fs = require('node:fs');

const POLL = 15_000;
const PHONE_RECENT = 60 * 60_000; // the phone page was used within the last hour
const RETRY = [2_000, 10_000, 30_000]; // then give up: a session that keeps dying needs a person
const RETRY_WINDOW = 10 * 60_000;
const MARK = '{"type":"bridge-session"';

/** Claude writes a bridge-session line to the conversation file whenever Remote Control starts
 *  (with an id) or ends (with an empty one). The last one says how things stand. The files grow to
 *  many MB, so each look reads only what was added since the one before. */
function createRemoteWatch() {
  const seen = new Map(); // file -> { size, rest, on }
  return async function isRemote(file) {
    if (!file) return false;
    let size;
    try { size = (await fs.promises.stat(file)).size; } catch { return false; }
    let st = seen.get(file);
    if (!st || size < st.size) seen.set(file, st = { size: 0, rest: Buffer.alloc(0), on: false });
    if (size === st.size) return st.on;
    const parts = [st.rest];
    for await (const chunk of fs.createReadStream(file, { start: st.size, end: size - 1 })) parts.push(chunk);
    const data = Buffer.concat(parts);
    const end = data.lastIndexOf(10) + 1; // the last line may still be half written
    st.size = size;
    st.rest = Buffer.from(data.subarray(end)); // a copy, so the big buffer can be freed
    for (let from = 0; from < end;) {
      const nl = data.indexOf(10, from);
      if (data.toString('latin1', from, from + MARK.length) === MARK) {
        try { st.on = !!JSON.parse(data.toString('utf8', from, nl)).bridgeSessionId; } catch { /* not a line we know */ }
      }
      from = nl + 1;
    }
    return st.on;
  };
}

/** Sessions that must stay up: marked by hand, or in use through Remote Control. */
const staysUp = (s, settings) => !!s.keepAwake || (!!s.remote && settings.keepRemote !== false);

/** May this idle session be stopped to save memory? `limit` 0 = as soon as it is idle. */
function canSleep(s, l, { now, limit, onScreen, settings }) {
  return s.kind === 'claude' && !onScreen && !staysUp(s, settings)
    && (l.status === 'done' || l.status === 'idle') && now - l.lastActive >= limit;
}

/** How long to wait before starting a crashed session again, or null to leave it stopped. */
function retryDelay(crashes, now) {
  const recent = crashes.filter((t) => now - t < RETRY_WINDOW).length;
  return recent < RETRY.length ? RETRY[recent] : null;
}

function init(ctx) {
  const { ipcMain, bus, live, send } = ctx;
  const isRemote = createRemoteWatch();
  const crashes = new Map(); // tab -> times
  const tell = (s) => send('session:awake', { id: s.id, remote: !!s.remote, keepAwake: !!s.keepAwake });

  let blocker = null;
  function holdPc() {
    const { powerSaveBlocker } = require('electron');
    const want = [...live.keys()].some((id) => { const s = ctx.state.sessions.find((x) => x.id === id); return s && staysUp(s, ctx.settings()); })
      || Date.now() - (ctx.phoneSeen || 0) < PHONE_RECENT;
    if (want && blocker === null) blocker = powerSaveBlocker.start('prevent-app-suspension');
    else if (!want && blocker !== null) { powerSaveBlocker.stop(blocker); blocker = null; }
  }

  let busy = false;
  async function poll() {
    if (busy) return;
    busy = true;
    try {
      for (const id of [...live.keys()]) {
        const s = ctx.state.sessions.find((x) => x.id === id);
        if (!s || s.kind !== 'claude') continue;
        const on = await isRemote(ctx.transcriptFile(s.claudeId));
        if (on === !!s.remote || !live.has(id)) continue;
        s.remote = on;
        ctx.saveState();
        tell(s);
      }
      holdPc();
    } finally { busy = false; }
  }
  setInterval(() => poll().catch(() => {}), POLL).unref();

  bus.on('exit', ({ session: s, exitCode, cols, rows }) => {
    holdPc();
    if (!exitCode || s.kind !== 'claude' || !staysUp(s, ctx.settings())) return; // 0: you ended it yourself
    const list = crashes.get(s.id) || [];
    const wait = retryDelay(list, Date.now());
    crashes.set(s.id, [...list, Date.now()].slice(-10));
    if (wait === null) return send('app:error', `${s.name} keeps stopping, so Tando left it stopped`);
    setTimeout(() => {
      if (live.has(s.id) || !ctx.getWin() || !ctx.state.sessions.includes(s)) return;
      ctx.wakeSession(s.id, cols, rows).catch((e) => send('app:error', e.message));
    }, wait);
  });

  ipcMain.handle('session:keepAwake', (_e, id, on) => {
    const s = ctx.state.sessions.find((x) => x.id === id);
    if (!s) throw new Error('no such session');
    s.keepAwake = !!on;
    ctx.saveState();
    tell(s);
    holdPc();
    return s.keepAwake;
  });
}

module.exports = { init, createRemoteWatch, staysUp, canSleep, retryDelay };
