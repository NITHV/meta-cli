'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createUsage, createLimits, forecast, summarize, localDay } = require('../lib/usage');
const { findSecrets, parseBranchLine, branchName } = require('../lib/source');
const { nextAt, resumeTime, LIMIT_RE } = require('../lib/queue');
const { parseStatus } = require('../lib/git');
const { parseGrep } = require('../lib/search');
const { isNewer } = require('../lib/updates');

const MIN = 60_000, HOUR = 60 * MIN;

test('forecast: only speaks up when the limit would run out before it resets', () => {
  const now = Date.now();
  const limit = { used: 60, resetsAt: now + 3 * HOUR };
  const hot = [{ at: now - 30 * MIN, used: 30 }, { at: now - 10 * MIN, used: 50 }]; // 1% a minute
  assert.equal(Math.round((forecast(hot, limit, now) - now) / MIN), 40);
  assert.equal(forecast([{ at: now - 50 * MIN, used: 59 }, { at: now, used: 60 }], limit, now), null); // slow: resets first
  assert.equal(forecast([{ at: now - 2 * MIN, used: 40 }, { at: now, used: 60 }], limit, now), null); // too short to be a pace
  assert.equal(forecast(hot, { used: 60, resetsAt: now - 1 }, now), null);
});

test('limits: ignore an older reading, drop a window once it has reset', () => {
  const now = Date.now();
  const L = createLimits(null, () => {});
  L.update({ five_hour: { used: 40, resetsAt: now + HOUR } }, now);
  L.update({ five_hour: { used: 12, resetsAt: now + HOUR } }, now); // an idle tab repeating old news
  assert.equal(L.view(now).five_hour.used, 40);
  assert.deepEqual(L.view(now + 2 * HOUR), {});
  L.update({ five_hour: { used: 1, resetsAt: now + 6 * HOUR } }, now + 2 * HOUR);
  assert.equal(L.view(now + 2 * HOUR).five_hour.used, 1);
});

test('usage: reads only new lines, survives a half-written one, counts each reply once', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'tando-usage-'));
  fs.mkdirSync(path.join(base, 'p'));
  const f = path.join(base, 'p', 's.jsonl');
  const line = (id, out) => JSON.stringify({ type: 'assistant', sessionId: 's', cwd: 'D:/x', timestamp: new Date().toISOString(), message: { id, usage: { input_tokens: 1, output_tokens: out } } }) + '\n';
  const u = createUsage({ base });
  fs.writeFileSync(f, line('a', 10) + line('a', 12) + line('b', 5).slice(0, 40));
  await u.scan();
  assert.equal(u.summary().bySession.s.output, 12); // same message id: the last count wins
  fs.writeFileSync(f, line('a', 10) + line('a', 12) + line('b', 5));
  await u.scan();
  assert.equal(u.summary().bySession.s.output, 17);
  assert.equal(u.summary().bySession.s.replies, 2);
  fs.rmSync(base, { recursive: true });
});

test('usage by day follows the local clock', () => {
  const at = new Date(2026, 11, 25, 1, 30).getTime(); // 01:30 local is still the 25th
  assert.equal(localDay(at), '2026-12-25');
  const s = summarize([{ ts: at, sid: 's', cwd: '', input: 1, output: 1, cacheWrite: 0, cacheRead: 0 }], at + 1000);
  assert.deepEqual(Object.keys(s.days), ['2026-12-25']);
});

test('queue start times', () => {
  const now = new Date(2026, 0, 1, 23, 0).getTime();
  assert.equal(nextAt('02:30', now), new Date(2026, 0, 2, 2, 30).getTime()); // tomorrow
  assert.equal(nextAt('23:15', now), new Date(2026, 0, 1, 23, 15).getTime());
  assert.equal(nextAt('25:00', now), null);
  assert.equal(nextAt('soon', now), null);
  const five = { used: 100, resetsAt: now + HOUR }, week = { used: 100, resetsAt: now + 50 * HOUR };
  assert.equal(resumeTime({ five_hour: five }, now), now + HOUR + MIN);
  assert.equal(resumeTime({ five_hour: five, seven_day: week }, now), now + 50 * HOUR + MIN); // the longer one blocks
  assert.equal(resumeTime({}, now), null);
  assert.match("You've hit your session limit", LIMIT_RE);
  assert.doesNotMatch('added a limit parameter to the query', LIMIT_RE);
});

test('git output parsing', () => {
  assert.deepEqual(parseBranchLine('## main...origin/main [ahead 2, behind 1]'), { branch: 'main', upstream: 'origin/main', ahead: 2, behind: 1 });
  assert.equal(parseBranchLine('## feature/x').ahead, null);
  assert.equal(parseBranchLine('## a...origin/a [gone]').upstream, '');
  assert.equal(parseBranchLine('## No commits yet on main').empty, true);
  assert.equal(parseBranchLine('## HEAD (no branch)').detached, true);
  const st = parseStatus('R  new name.txt\0old.txt\0?? a b.txt\0 M c.txt\0UU d.txt\0');
  assert.deepEqual(st.map((f) => f.path), ['new name.txt', 'a b.txt', 'c.txt', 'd.txt']);
  assert.equal(st[0].from, 'old.txt');
  assert.equal(st[1].untracked, true);
  assert.equal(st[2].staged, false);
  assert.equal(st[3].conflict, true);
  assert.deepEqual(parseGrep('src/a:b.js\0' + '12\0  hit: 1\r\nnode_modules/x\0' + '1\0no\n', new Set(['node_modules'])), [{ path: 'src/a:b.js', line: 12, text: 'hit: 1' }]);
  assert.equal(branchName('  fix the: bug? '), 'fix-the-bug');
  assert.equal(branchName('--force'), 'force');
});

test('secret guard', () => {
  const diff = '+++ b/a.js\n+const k = "' + 'AKIA' + 'ABCDEFGHIJKLMNOP";\n-password = "removed-already"\n+++ b/b.js\n+ok\n';
  const found = findSecrets(['a.js', 'config/.env.local'], diff);
  assert.deepEqual(found.map((f) => [f.file, f.kind]), [['config/.env.local', 'secret-looking file'], ['a.js', 'AWS access key']]);
});

test('version comparison', () => {
  assert.equal(isNewer('0.9.1', 'v0.10.0'), true);
  assert.equal(isNewer('0.3.0', 'v0.3.0'), false);
  assert.equal(isNewer('1.0.0', 'v0.9.9'), false);
});
