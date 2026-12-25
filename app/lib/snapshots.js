// What did that shell command change? Claude's edit tools name their file, but `npm run format`
// or `sed -i` don't. So Tando takes a cheap picture of the project before and after each command
// and compares the two.
//
// The picture is a git tree written through a private index and a private object store
// (GIT_INDEX_FILE, GIT_OBJECT_DIRECTORY), so the user's repository, staging area and history are
// never touched. Git's own stat cache makes the second and later pictures fast.
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { git, tryGit, nul } = require('./git');

const MAX_FILE = 2 * 1024 * 1024;
const MAX_UNTRACKED = 3000;
const MAX_CHANGED = 200; // more than this is a checkout or an install, not an edit

function createSnapshots(storeDir) {
  const repos = new Map(); // root -> Promise<{ env, top } | null>
  const queues = new Map(); // root -> Promise: one picture at a time per project

  async function open(root) {
    const top = (await tryGit(root, ['rev-parse', '--show-toplevel'])).trim();
    if (!top) return null;
    const objects = path.resolve(root, (await git(root, ['rev-parse', '--git-path', 'objects'])).trim());
    const dir = path.join(storeDir, crypto.createHash('sha1').update(top.toLowerCase()).digest('hex').slice(0, 16));
    fs.rmSync(dir, { recursive: true, force: true }); // pictures only matter while Tando runs
    fs.mkdirSync(path.join(dir, 'objects'), { recursive: true });
    const index = path.join(dir, 'index');
    const real = path.resolve(root, (await git(root, ['rev-parse', '--git-path', 'index'])).trim());
    try { fs.copyFileSync(real, index); } catch { /* no commits or empty index yet */ }
    const env = { ...process.env, GIT_INDEX_FILE: index, GIT_OBJECT_DIRECTORY: path.join(dir, 'objects'), GIT_ALTERNATE_OBJECT_DIRECTORIES: objects, GIT_OPTIONAL_LOCKS: '0' };
    // Where the project sits inside the repository, in git's words. Comparing paths ourselves goes wrong when the
    // same folder has two names: a short path (RUNNER~1), a junction, a mapped drive.
    const prefix = (await git(root, ['rev-parse', '--show-prefix'])).trim();
    return { env, top: path.resolve(top), prefix };
  }
  const repo = (root) => { if (!repos.has(root)) repos.set(root, open(root).catch(() => null)); return repos.get(root); };

  // Store bytes as they are on disk: no line-ending conversion, no filters.
  const RAW = ['-c', 'core.autocrlf=false', '-c', 'core.safecrlf=false', '-c', 'core.fsmonitor=false'];

  async function picture(root) {
    const r = await repo(root);
    if (!r) return null;
    const run = (args, opts) => git(r.top, [...RAW, ...args], { env: r.env, timeout: 20_000, ...opts });
    await run(['add', '-u', '--ignore-errors']).catch(() => {});
    const untracked = nul(await run(['ls-files', '-o', '--exclude-standard', '-z']));
    const small = untracked.slice(0, MAX_UNTRACKED).filter((f) => { try { const s = fs.lstatSync(path.join(r.top, f)); return s.isFile() && s.size <= MAX_FILE; } catch { return false; } });
    if (small.length) await run(['update-index', '--add', '-z', '--stdin'], { input: small.join('\0') + '\0' });
    const tree = (await run(['write-tree'])).trim();
    const head = (await tryGit(r.top, ['rev-parse', 'HEAD'])).trim();
    return { tree, head, top: r.top };
  }

  /** Serialize per project: two sessions must not write the same private index at once. */
  function take(root) {
    const next = (queues.get(root) || Promise.resolve()).then(() => picture(root)).catch(() => null);
    queues.set(root, next);
    return next;
  }

  /** [{ file (relative to root), before, after }], contents as text; null = the file didn't exist. */
  async function compare(root, a, b) {
    if (!a || !b || a.tree === b.tree || a.head !== b.head) return []; // a new HEAD means a commit or checkout
    const r = await repo(root);
    const run = (args, opts) => git(r.top, args, { env: r.env, ...opts });
    const names = nul(await run(['diff-tree', '-r', '-z', '--name-only', '--no-renames', a.tree, b.tree]));
    if (names.length > MAX_CHANGED) return [];
    const text = (buf) => (buf.length > MAX_FILE || buf.subarray(0, 8000).includes(0) ? undefined : buf.toString('utf8'));
    const stored = async (tree, f, how) => { try { return text(await run(['cat-file', ...how, `${tree}:${f}`], { raw: true })); } catch { return null; } };
    const out = [];
    for (const f of names) {
      const abs = path.join(r.top, f);
      if (!f.startsWith(r.prefix)) continue; // the project is a subfolder of the repo
      const rel = f.slice(r.prefix.length);
      // "After" is what's on disk now. "Before" comes out of git, which may hold LF where the disk had
      // CRLF: match the file's current line endings, or git's checkout rules when the file is gone.
      let after = null;
      try { after = text(fs.readFileSync(abs)); } catch { /* deleted */ }
      let before = await stored(a.tree, f, after === null ? ['--filters'] : ['blob']);
      if (before === undefined || after === undefined) continue; // binary or too large to undo
      if (before != null && after != null && after.includes('\r\n') && !before.includes('\r\n')) before = before.replace(/\n/g, '\r\n');
      if (before !== after) out.push({ file: rel, before, after });
    }
    return out;
  }

  return { take, compare };
}

module.exports = { createSnapshots };
