// Text search in project files (git grep in a repo, else a plain scan) and in past Claude
// conversations for this project (Claude's local transcripts).
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { git } = require('./git');

const MAX_HITS = 300;

/** Claude names a project's transcript folder after its path: every non-alphanumeric becomes '-'. */
const transcriptDir = (project) => path.join(os.homedir(), '.claude', 'projects', project.replace(/[^a-zA-Z0-9]/g, '-'));

function parseGrep(out, ignore) {
  const hits = [];
  for (const line of out.split(/\r?\n/)) { // CRLF files: a trailing \r would defeat the regex's "."
    const m = /^(.+?)\0(\d+)\0(.*)$/.exec(line);
    if (m && !m[1].split('/').some((p) => ignore.has(p))) hits.push({ path: m[1], line: Number(m[2]), text: m[3].trim().slice(0, 200) });
    if (hits.length >= MAX_HITS) break;
  }
  return hits;
}

/** One transcript line -> { role, text, at } or null for tool results, system notes and subagents. */
function readTurn(line) {
  if (!line.includes('"message"')) return null;
  let o;
  try { o = JSON.parse(line); } catch { return null; }
  if (o.isSidechain || (o.type !== 'user' && o.type !== 'assistant')) return null;
  const c = o.message?.content;
  const text = typeof c === 'string' ? c : Array.isArray(c) ? c.filter((p) => p.type === 'text').map((p) => p.text).join(' ') : '';
  return text && !text.startsWith('<') ? { role: o.type, text, at: Date.parse(o.timestamp) || 0 } : null;
}

function init(ctx) {
  const { ipcMain } = ctx;

  ipcMain.handle('search:files', async (_e, query) => {
    const q = String(query || '');
    const root = ctx.state.project;
    if (!root || q.trim().length < 2) return [];
    try {
      return parseGrep(await git(root, ['grep', '-n', '-z', '-I', '-i', '-F', '--untracked', '-e', q]), ctx.IGNORE);
    } catch (err) {
      if (err.code === 1) return []; // git grep: no matches
    }
    const lq = q.toLowerCase();
    const hits = [];
    for (const f of ctx.files()) {
      let text;
      try {
        const abs = path.join(root, f);
        if ((await fs.promises.stat(abs)).size > 1 << 20) continue;
        text = await fs.promises.readFile(abs, 'utf8');
      } catch { continue; }
      if (text.includes('\0')) continue;
      text.split('\n').forEach((l, i) => { if (hits.length < MAX_HITS && l.toLowerCase().includes(lq)) hits.push({ path: f, line: i + 1, text: l.trim().slice(0, 200) }); });
      if (hits.length >= MAX_HITS) break;
    }
    return hits;
  });

  ipcMain.handle('search:chats', async (_e, query) => {
    const lq = String(query || '').toLowerCase().trim();
    if (!ctx.state.project || lq.length < 2) return [];
    const dir = transcriptDir(ctx.state.project);
    const files = (await fs.promises.readdir(dir).catch(() => [])).filter((f) => f.endsWith('.jsonl'));
    const results = [];
    for (const f of files) {
      const claudeId = f.slice(0, -6);
      let text;
      try { text = await fs.promises.readFile(path.join(dir, f), 'utf8'); } catch { continue; }
      if (!text.toLowerCase().includes(lq)) continue;
      let first = '', at = 0, hits = 0, snippet = '';
      for (const line of text.split('\n')) {
        const t = readTurn(line);
        if (!t) continue;
        if (!first && t.role === 'user') first = t.text.slice(0, 120);
        at = t.at || at;
        const idx = t.text.toLowerCase().indexOf(lq);
        if (idx < 0) continue;
        hits++;
        snippet ||= (idx > 60 ? '…' : '') + t.text.slice(Math.max(0, idx - 60), idx + 120).replace(/\s+/g, ' ');
      }
      if (!hits) continue;
      const tab = ctx.state.sessions.find((s) => s.claudeId === claudeId);
      results.push({ claudeId, title: tab?.name || first || claudeId.slice(0, 8), at, hits, snippet, sessionId: tab?.id ?? null });
    }
    return results.sort((a, b) => b.at - a.at).slice(0, 50);
  });
}

module.exports = { init, parseGrep, readTurn };
