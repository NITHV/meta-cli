// Tokens and plan limits.
//
// Token counts: Claude Code logs every reply in ~/.claude/projects/*/*.jsonl. Only new bytes are
// read, in small async steps, so a big history never freezes the terminals.
// Plan limits: Claude Code's status line reports the real 5-hour and weekly usage (see bridge.js).
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const KEEP_DAYS = 30;
const CHUNK = 4 << 20;

/** Local calendar day, "2026-12-25". (toISOString is UTC: in India that files work before 05:30 under yesterday.) */
function localDay(ts) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function parseUsageLine(line, fallbackTs = 0) {
  if (!line.includes('"usage"')) return null;
  let o;
  try { o = JSON.parse(line); } catch { return null; }
  const u = o.message?.usage;
  if (o.type !== 'assistant' || !u) return null;
  return {
    key: o.message.id || o.uuid, ts: Date.parse(o.timestamp) || fallbackTs, sid: o.sessionId, cwd: o.cwd || '',
    input: u.input_tokens || 0, output: u.output_tokens || 0, cacheWrite: u.cache_creation_input_tokens || 0, cacheRead: u.cache_read_input_tokens || 0,
  };
}

function summarize(entries, now = Date.now()) {
  const midnight = new Date(now); midnight.setHours(0, 0, 0, 0);
  const z = () => ({ input: 0, output: 0, cacheWrite: 0, cacheRead: 0, total: 0, replies: 0 });
  const add = (a, e) => { a.input += e.input; a.output += e.output; a.cacheWrite += e.cacheWrite; a.cacheRead += e.cacheRead; a.total += e.input + e.output + e.cacheWrite; a.replies++; };
  const out = { today: z(), window5h: z(), bySession: {}, days: {}, projects: {} };
  for (const e of entries) {
    if (e.ts >= midnight.getTime()) add(out.today, e);
    if (e.ts >= now - 5 * 3600_000) add(out.window5h, e);
    if (e.sid) add((out.bySession[e.sid] ??= z()), e);
    add((out.days[localDay(e.ts)] ??= z()), e);
    if (e.cwd && e.ts >= now - 7 * 86400_000) add((out.projects[e.cwd] ??= z()), e);
  }
  return out;
}

/**
 * Burn rate, borrowed from SLO alerting: at the pace of the last hour, does this window run out
 * before it resets? samples: [{ at, used }] oldest first. Returns the time it would hit 100%, or null.
 */
function forecast(samples, limit, now = Date.now()) {
  if (!limit || limit.resetsAt <= now || limit.used >= 100) return null;
  const recent = samples.filter((s) => s.at >= now - 3600_000 && s.at <= now && s.used <= limit.used); // a reset drops "used"
  if (recent.length < 2) return null;
  const a = recent[0];
  const minutes = (now - a.at) / 60_000;
  if (minutes < 10) return null; // too short to call it a pace
  const perMinute = (limit.used - a.used) / minutes;
  if (perMinute <= 0) return null;
  const at = now + ((100 - limit.used) / perMinute) * 60_000;
  return at < limit.resetsAt ? Math.round(at) : null;
}

function createUsage({ base = path.join(os.homedir(), '.claude', 'projects'), onChange = () => {} } = {}) {
  const seen = new Map(); // message id -> entry
  const offsets = new Map(); // file -> bytes parsed
  let running = null;

  async function readNew(file, size, mtime) {
    let from = offsets.get(file) ?? 0;
    if (size < from) from = 0; // rewritten
    if (size <= from) return false;
    const fh = await fs.promises.open(file, 'r');
    let changed = false;
    try {
      let rest = Buffer.alloc(0);
      let pos = from;
      while (pos < size) {
        const buf = Buffer.alloc(Math.min(CHUNK, size - pos));
        const { bytesRead } = await fh.read(buf, 0, buf.length, pos);
        if (!bytesRead) break;
        pos += bytesRead;
        const data = Buffer.concat([rest, buf.subarray(0, bytesRead)]);
        const nl = data.lastIndexOf(10);
        if (nl < 0) { rest = data; continue; }
        for (const line of data.subarray(0, nl).toString('utf8').split('\n')) {
          const e = parseUsageLine(line, mtime);
          if (e) { seen.set(e.key, e); changed = true; }
        }
        rest = data.subarray(nl + 1);
        offsets.set(file, pos - rest.length); // a half-written last line is read again next time
        await new Promise((r) => setImmediate(r)); // let terminal output through
      }
    } finally { await fh.close(); }
    return changed;
  }

  function scan() {
    running ??= (async () => {
      const cutoff = Date.now() - KEEP_DAYS * 86400_000;
      let changed = false;
      const dirs = await fs.promises.readdir(base, { withFileTypes: true }).catch(() => []);
      for (const d of dirs) {
        if (!d.isDirectory()) continue;
        const dir = path.join(base, d.name);
        for (const f of await fs.promises.readdir(dir).catch(() => [])) {
          if (!f.endsWith('.jsonl')) continue;
          const file = path.join(dir, f);
          try {
            const st = await fs.promises.stat(file);
            if (st.mtimeMs >= cutoff && await readNew(file, st.size, st.mtimeMs)) changed = true;
          } catch { /* deleted or locked: next time */ }
        }
      }
      if (changed) onChange(summarize(seen.values()));
      return changed;
    })().finally(() => { running = null; });
    return running;
  }

  return { scan, summary: () => summarize(seen.values()) };
}

/** Keeps the latest plan limits plus a short history for the forecast. */
function createLimits(saved, onChange) {
  let current = saved?.current || {};
  let samples = saved?.samples || {};
  const view = (now = Date.now()) => Object.fromEntries(Object.entries(current).filter(([, l]) => l.resetsAt > now)
    .map(([k, l]) => [k, { ...l, runsOutAt: forecast(samples[k] || [], l, now) }]));
  return {
    update(next, now = Date.now()) {
      let changed = false;
      for (const [k, l] of Object.entries(next)) {
        const old = current[k];
        // Several sessions report; an idle one can repeat an older, lower figure for the same window.
        if (old && old.resetsAt === l.resetsAt && l.used < old.used) continue;
        if (!old || old.used !== l.used || old.resetsAt !== l.resetsAt) changed = true;
        current = { ...current, [k]: l };
        const list = old && old.resetsAt !== l.resetsAt ? [] : (samples[k] || []);
        const last = list[list.length - 1];
        if (!last || last.used !== l.used || now - last.at > 5 * 60_000) list.push({ at: now, used: l.used });
        samples = { ...samples, [k]: list.filter((s) => s.at > now - 2 * 3600_000).slice(-60) };
      }
      if (changed) onChange(view(now), { current, samples });
      return changed;
    },
    view,
  };
}

module.exports = { createUsage, createLimits, summarize, forecast, localDay, parseUsageLine };
