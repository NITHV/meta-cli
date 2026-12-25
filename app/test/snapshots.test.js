'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { createSnapshots } = require('../lib/snapshots');

function repo(autocrlf = 'false') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tando-snap-'));
  const git = (...a) => execFileSync('git', a, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  git('init', '-q');
  for (const [k, v] of [['user.name', 't'], ['user.email', 't@t'], ['core.autocrlf', autocrlf]]) git('config', k, v);
  const put = (f, s) => { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), s); };
  return { dir, git, put, snaps: createSnapshots(path.join(dir, '..', path.basename(dir) + '-store')), done: () => { for (const d of [dir, dir + '-store']) fs.rmSync(d, { recursive: true, force: true }); } };
}

test('finds what a command created, edited and deleted, and nothing else', async () => {
  const r = repo();
  r.put('a.txt', 'one\n'); r.put('b.txt', 'bee\n'); r.put('gone.txt', 'bye\n'); r.put('.gitignore', 'ignored/\n');
  r.git('add', '-A'); r.git('commit', '-qm', 'init');
  r.put('a.txt', 'one, not committed\n'); // the user's own work in progress
  r.put('draft.txt', 'untracked draft\n');
  const before = await r.snaps.take(r.dir);
  r.put('a.txt', 'two\n'); r.put('src/new.txt', 'new\n'); r.put('draft.txt', 'changed\n'); r.put('ignored/x', 'x'); fs.rmSync(path.join(r.dir, 'gone.txt'));
  const list = await r.snaps.compare(r.dir, before, await r.snaps.take(r.dir));
  assert.deepEqual(Object.fromEntries(list.map((c) => [c.file, [c.before, c.after]])), {
    'a.txt': ['one, not committed\n', 'two\n'], // the uncommitted version, not HEAD's
    'draft.txt': ['untracked draft\n', 'changed\n'],
    'gone.txt': ['bye\n', null],
    'src/new.txt': [null, 'new\n'],
  });
  r.done();
});

test('leaves the repository and its staging area alone', async () => {
  const r = repo();
  r.put('a.txt', 'one\n'); r.git('add', '-A'); r.git('commit', '-qm', 'init');
  r.put('a.txt', 'staged\n'); r.git('add', 'a.txt'); r.put('a.txt', 'edited\n'); r.put('new.txt', 'n\n');
  const state = () => r.git('status', '--porcelain') + r.git('ls-files', '-s') + r.git('count-objects');
  const was = state();
  const before = await r.snaps.take(r.dir);
  r.put('new.txt', 'nn\n');
  assert.equal((await r.snaps.compare(r.dir, before, await r.snaps.take(r.dir))).length, 1);
  r.put('new.txt', 'n\n');
  assert.equal(state(), was);
  r.done();
});

test('keeps Windows line endings in what undo would write back', async () => {
  const r = repo('true');
  r.put('w.txt', 'one\r\ntwo\r\n'); r.put('del.txt', 'x\r\ny\r\n'); r.git('add', '-A'); r.git('commit', '-qm', 'init');
  const before = await r.snaps.take(r.dir);
  r.put('w.txt', 'one\r\nTWO\r\n'); fs.rmSync(path.join(r.dir, 'del.txt'));
  const list = await r.snaps.compare(r.dir, before, await r.snaps.take(r.dir));
  assert.equal(list.find((c) => c.file === 'w.txt').before, 'one\r\ntwo\r\n');
  assert.equal(list.find((c) => c.file === 'del.txt').before, 'x\r\ny\r\n');
  r.done();
});

test('a commit or checkout is not an edit; no repository means no tracking', async () => {
  const r = repo();
  r.put('a.txt', 'one\n'); r.git('add', '-A'); r.git('commit', '-qm', 'init');
  const before = await r.snaps.take(r.dir);
  r.put('a.txt', 'two\n'); r.git('commit', '-qam', 'two');
  assert.deepEqual(await r.snaps.compare(r.dir, before, await r.snaps.take(r.dir)), []);
  const plain = fs.mkdtempSync(path.join(os.tmpdir(), 'tando-plain-'));
  assert.equal(await r.snaps.take(plain), null);
  fs.rmSync(plain, { recursive: true }); r.done();
});

test('works from a subfolder of a repository', async () => {
  const r = repo();
  r.put('app/a.txt', 'one\n'); r.put('other/b.txt', 'b\n'); r.git('add', '-A'); r.git('commit', '-qm', 'init');
  const sub = path.join(r.dir, 'app');
  const before = await r.snaps.take(sub);
  r.put('app/a.txt', 'two\n'); r.put('other/b.txt', 'bb\n');
  assert.deepEqual((await r.snaps.compare(sub, before, await r.snaps.take(sub))).map((c) => c.file), ['a.txt']);
  r.done();
});

test('works when the folder is opened under another name', async () => {
  const r = repo();
  r.put('sub/a.txt', 'one\n'); r.git('add', '-A'); r.git('commit', '-qm', 'init');
  const link = `${r.dir}-link`;
  fs.symlinkSync(r.dir, link, 'junction');
  try {
    for (const [root, file] of [[link, 'sub/a.txt'], [path.join(link, 'sub'), 'a.txt']]) {
      r.put('sub/a.txt', 'one\n');
      const before = await r.snaps.take(root);
      r.put('sub/a.txt', 'two\n');
      assert.deepEqual(await r.snaps.compare(root, before, await r.snaps.take(root)), [{ file, before: 'one\n', after: 'two\n' }]);
    }
  } finally { fs.unlinkSync(link); r.done(); }
});
