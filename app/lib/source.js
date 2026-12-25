// Source control panel: status, diff, stage, commit (with the secret guard), branches, pull, push,
// history, and discarding a file with a way back.
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { git, tryGit, nul, parseStatus } = require('./git');

// Lines being added in this commit that look like credentials.
const SECRET_PATTERNS = [
  ['AWS access key', /\bAKIA[0-9A-Z]{16}\b/],
  ['GitHub token', /\b(ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}\b|\bgithub_pat_[A-Za-z0-9_]{40,}\b/],
  ['Anthropic API key', /\bsk-ant-[A-Za-z0-9_-]{20,}/],
  ['OpenAI-style API key', /\bsk-[A-Za-z0-9]{32,}\b/],
  ['Google API key', /\bAIza[0-9A-Za-z_-]{35}\b/],
  ['Slack token', /\bxox[abprs]-[A-Za-z0-9-]{10,}/],
  ['Private key', /-----BEGIN (RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----/],
  ['Password or secret assignment', /\b(password|passwd|secret|api[_-]?key|access[_-]?token)\b\s*[:=]\s*['"][^'"\s]{8,}['"]/i],
];
const SECRET_FILE = /(^|\/)\.env(\.|$)|\.(pem|p12|pfx|keystore|jks)$/i;

/** Scan `git diff --cached -U0` output plus the staged file names. */
function findSecrets(names, diff) {
  const found = names.filter((n) => SECRET_FILE.test(n)).map((n) => ({ file: n, kind: 'secret-looking file', line: '' }));
  let file = '';
  for (const line of diff.split(/\r?\n/)) {
    if (line.startsWith('+++ ')) { file = line.replace(/^\+\+\+ (b\/)?/, ''); continue; }
    if (!line.startsWith('+') || line.startsWith('+++')) continue;
    const hit = SECRET_PATTERNS.find(([, re]) => re.test(line));
    if (hit) found.push({ file, kind: hit[0], line: line.slice(1).trim().slice(0, 80) });
  }
  return found;
}

/** "## main...origin/main [ahead 1, behind 2]" */
function parseBranchLine(line) {
  const l = line.replace(/^## /, '');
  const fresh = /^No commits yet on (.+)$/.exec(l);
  if (fresh) return { branch: fresh[1], upstream: '', ahead: null, behind: null, empty: true };
  if (l.startsWith('HEAD (no branch)')) return { branch: '', upstream: '', ahead: null, behind: null, detached: true };
  const m = /^(.+?)(?:\.\.\.(\S+))?(?: \[(.+)\])?$/.exec(l) || [];
  const n = (word) => Number(new RegExp(`${word} (\\d+)`).exec(m[3] || '')?.[1] || 0);
  const upstream = m[2] && m[3] !== 'gone' ? m[2] : '';
  return { branch: m[1] || l, upstream, ahead: upstream ? n('ahead') : null, behind: upstream ? n('behind') : null };
}

/** A branch name git will accept, from whatever was typed. */
const branchName = (s) => String(s || '').trim().replace(/\s+/g, '-').replace(/[~^:?*[\]\\]|\.\.|@\{|\/\/+/g, '').replace(/^[-/.]+|[/.]+$/g, '').slice(0, 100);

function init(ctx) {
  const { ipcMain } = ctx;
  const root = () => { if (!ctx.state.project) throw new Error('open a folder first'); return ctx.state.project; };
  const run = (args, opts) => git(root(), args, opts);
  const paths = (list) => list.map((p) => (ctx.inProject(p), p));
  const visible = (f) => !f.path.split('/').some((seg) => ctx.IGNORE.has(seg));

  ipcMain.handle('git:status', async () => {
    if (!ctx.state.project) return { repo: false };
    let out;
    try { out = await run(['status', '--porcelain=v1', '-b', '-z', '-uall']); } catch { return { repo: false }; }
    const cut = out.indexOf('\0');
    return { repo: true, ...parseBranchLine(out.slice(0, cut)), files: parseStatus(out.slice(cut + 1)).filter(visible) };
  });

  const show = (rev, rel) => tryGit(root(), ['show', `${rev}:./${rel}`]);
  const onDisk = (rel) => { try { return fs.readFileSync(ctx.inProject(rel), 'utf8'); } catch { return ''; } };
  ipcMain.handle('git:diff', async (_e, rel, staged) => {
    ctx.inProject(rel);
    if (staged) return { before: await show('HEAD', rel), after: await show('', rel) };
    return { before: (await show('', rel)) || (await show('HEAD', rel)), after: onDisk(rel) };
  });
  ipcMain.handle('git:stage', async (_e, list) => { await run(['add', '--', ...paths(list)]); return true; });
  ipcMain.handle('git:unstage', async (_e, list) => {
    const hasHead = await tryGit(root(), ['rev-parse', '--verify', '-q', 'HEAD']);
    await run(hasHead ? ['reset', '-q', 'HEAD', '--', ...paths(list)] : ['rm', '-q', '--cached', '--', ...paths(list)]);
    return true;
  });
  ipcMain.handle('git:commit', async (_e, message, force = false) => {
    if (!String(message || '').trim()) throw new Error('write a commit message first');
    if (!force) {
      const names = (await run(['diff', '--cached', '--name-only', '-z'])).split('\0').filter(Boolean);
      const found = findSecrets(names, await run(['diff', '--cached', '-U0', '--no-color']));
      if (found.length) throw new Error('SECRETS:' + JSON.stringify(found.slice(0, 8)));
    }
    return (await run(['commit', '-F', '-'], { input: String(message) })).trim();
  });

  // ------------------------------------------------------------ discard, with a way back

  const discarded = new Map(); // token -> { project, rel, content }
  ipcMain.handle('git:discard', async (_e, rel) => {
    const abs = ctx.inProject(rel);
    let content = null;
    try { content = fs.readFileSync(abs); } catch { /* deleted: restoring it is the discard */ }
    const tracked = await tryGit(root(), ['ls-files', '--error-unmatch', '--', rel]);
    if (tracked) await run(['checkout', '-q', '--', rel]);
    else await ctx.shell.trashItem(abs); // a new file has no other copy: Recycle Bin, not delete
    const token = crypto.randomUUID();
    discarded.set(token, { abs, content });
    if (discarded.size > 50) discarded.delete(discarded.keys().next().value);
    return token;
  });
  ipcMain.handle('git:undiscard', (_e, token) => {
    const d = discarded.get(token);
    if (!d) throw new Error('that change is no longer kept');
    if (d.content === null) fs.rmSync(d.abs, { force: true });
    else { fs.mkdirSync(path.dirname(d.abs), { recursive: true }); fs.writeFileSync(d.abs, d.content); }
    discarded.delete(token);
    return true;
  });

  // ------------------------------------------------------------ branches, pull, push, history

  ipcMain.handle('git:branches', async () => {
    const f = '%(refname:short)%09%(HEAD)%09%(committerdate:unix)%09%(upstream:short)%09%(contents:subject)';
    const out = await run(['for-each-ref', '--sort=-committerdate', `--format=${f}`, 'refs/heads']);
    return out.split('\n').filter(Boolean).map((l) => {
      const [name, head, at, upstream, subject] = l.split('\t');
      return { name, current: head === '*', at: Number(at) * 1000, upstream, subject };
    }).filter((b) => !b.name.startsWith('meta/')).slice(0, 100); // meta/* belong to isolated sessions and the queue
  });
  ipcMain.handle('git:switch', async (_e, name, create = false) => {
    const b = branchName(name);
    if (!b) throw new Error('give the branch a name');
    await run(create ? ['switch', '-c', b] : ['switch', b]); // git refuses if it would overwrite your changes
    return b;
  });
  ipcMain.handle('git:pull', async () => {
    // Fast-forward only: a pull button should never start a merge you didn't ask for.
    const out = await run(['pull', '--ff-only'], { env: ctx.cleanEnv(), timeout: 120_000 });
    return /up to date/i.test(out) ? 'Already up to date' : 'Pulled';
  });
  ipcMain.handle('git:push', async () => {
    const env = ctx.cleanEnv();
    try { await run(['push'], { env, timeout: 120_000 }); } catch (e) {
      if (!/no upstream/i.test(e.stderr || '')) throw e;
      await run(['push', '-u', 'origin', 'HEAD'], { env, timeout: 120_000 });
    }
    return true;
  });
  ipcMain.handle('git:log', async (_e, limit = 40) => {
    const out = await tryGit(root(), ['log', `-${Math.min(200, Number(limit) || 40)}`, '--format=%H%x1f%an%x1f%at%x1f%D%x1f%s%x1e']);
    return out.split('\x1e').map((r) => r.trim()).filter(Boolean).map((r) => {
      const [hash, author, at, refs, subject] = r.split('\x1f');
      return { hash, author, at: Number(at) * 1000, refs: refs ? refs.split(', ').filter((x) => !x.includes('meta/')) : [], subject };
    });
  });
  const HASH = /^[0-9a-f]{7,40}$/;
  const parentOf = async (hash) => (await tryGit(root(), ['rev-parse', '--verify', '-q', `${hash}^`])).trim() || '4b825dc642cb6eb9a060e54bf8d69288fbee4904'; // the empty tree
  ipcMain.handle('git:commitFiles', async (_e, hash) => {
    if (!HASH.test(hash)) throw new Error('bad commit');
    return nul(await run(['diff', '--name-only', '-z', '--no-renames', '--relative', await parentOf(hash), hash])).slice(0, 500);
  });
  ipcMain.handle('git:commitDiff', async (_e, hash, rel) => {
    if (!HASH.test(hash)) throw new Error('bad commit');
    ctx.inProject(rel);
    return { before: await show(await parentOf(hash), rel), after: await show(hash, rel) };
  });

  /** Ask Claude (headless, cheap model) for a commit message from the staged diff. */
  ipcMain.handle('git:suggest', async () => {
    const diff = await run(['diff', '--cached', '--stat', '-p', '--no-color']);
    if (!diff.trim()) throw new Error('stage some files first');
    const exe = ctx.whichClaude();
    if (!exe) throw new Error('Claude Code was not found on PATH');
    const prompt = 'Write a git commit message for the staged diff on stdin. First line: imperative summary under 72 characters. ' +
      'Then a blank line and up to 4 short bullet points if useful. Output only the message, nothing else.';
    return new Promise((resolve, reject) => {
      const child = spawn(exe, ['-p', prompt, '--model', 'haiku', '--output-format', 'text'], { cwd: root(), env: ctx.cleanEnv(), windowsHide: true });
      let out = '', err = '';
      child.stdout.on('data', (d) => (out += d));
      child.stderr.on('data', (d) => (err += d));
      child.on('error', reject);
      child.on('close', (code) => (code === 0 && out.trim() ? resolve(out.trim().replace(/^```\w*\n?|```$/g, '').trim()) : reject(new Error(err.trim() || 'Claude gave no message'))));
      child.stdin.on('error', () => {});
      child.stdin.end(diff.slice(0, 60000));
    });
  });
}

module.exports = { init, findSecrets, parseBranchLine, branchName };
