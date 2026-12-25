// Git without freezing the app. Tando's main process also pumps every terminal, so a blocking
// child process (execFileSync) stalls all sessions until it returns. Everything here is async.
'use strict';
const { execFile } = require('node:child_process');

/** Run git and resolve with stdout. Rejects with git's own last lines of output as the message. */
function git(cwd, args, { input, env, timeout = 60_000, raw = false } = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile('git', args, {
      cwd, env: env || process.env, timeout, windowsHide: true,
      encoding: raw ? 'buffer' : 'utf8', maxBuffer: 64 << 20,
    }, (err, stdout, stderr) => {
      if (!err) return resolve(stdout);
      const text = String(stderr || '').trim() || String(stdout || '').trim() || err.message;
      reject(Object.assign(new Error(text.split('\n').slice(-4).join('\n')), { code: err.code, stderr: String(stderr || '') }));
    });
    child.stdin.on('error', () => {}); // git can exit before reading its input
    child.stdin.end(input ?? '');
  });
}

/** Same, but resolves with `fallback` instead of rejecting. */
const tryGit = (cwd, args, opts, fallback = '') => git(cwd, args, opts).catch(() => fallback);

const nul = (s) => String(s).split('\0').filter(Boolean);

/** Parse `git status --porcelain=v1 -z`. */
function parseStatus(out) {
  const files = [];
  const parts = String(out).split('\0');
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    if (!p) continue;
    const x = p[0], y = p[1], file = p.slice(3);
    const from = x === 'R' || x === 'C' ? parts[++i] : null; // a rename's next field is the old path
    files.push({
      path: file, from, staged: x !== ' ' && x !== '?', unstaged: y !== ' ' && x !== '?',
      untracked: x === '?', conflict: x === 'U' || y === 'U' || (x === 'A' && y === 'A') || (x === 'D' && y === 'D'),
      code: (x + y).trim() || '?',
    });
  }
  return files;
}

module.exports = { git, tryGit, nul, parseStatus };
