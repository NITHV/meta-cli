'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createRemoteWatch, canSleep, retryDelay } = require('../lib/keepalive');

const MIN = 60_000;
const bridge = (id) => JSON.stringify({ type: 'bridge-session', sessionId: 'x', bridgeSessionId: id, lastSequenceNum: 0 }) + '\n';

test('reads from the conversation file whether Remote Control is on, a piece at a time', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tando-keep-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const f = path.join(dir, 'a.jsonl');
  const isRemote = createRemoteWatch();
  assert.equal(await isRemote(f), false); // no conversation yet
  assert.equal(await isRemote(null), false);
  // The same words inside a message are not a sign of anything.
  fs.writeFileSync(f, JSON.stringify({ type: 'user', message: { content: bridge('cse_quoted') } }) + '\n');
  assert.equal(await isRemote(f), false);
  fs.appendFileSync(f, bridge('cse_1') + '{"type":"user"}\n');
  assert.equal(await isRemote(f), true);
  const off = bridge('');
  fs.appendFileSync(f, off.slice(0, 40)); // caught in the middle of a write
  assert.equal(await isRemote(f), true);
  fs.appendFileSync(f, off.slice(40));
  assert.equal(await isRemote(f), false);
  fs.writeFileSync(f, bridge('cse_2')); // a shorter file: start over
  assert.equal(await isRemote(f), true);
});

test('an idle session sleeps, unless you use it from elsewhere', () => {
  const now = Date.now();
  const l = { status: 'done', lastActive: now - 31 * MIN };
  const at = (s, extra = {}, live = l) => canSleep({ kind: 'claude', ...s }, live, { now, limit: 30 * MIN, onScreen: false, settings: { keepRemote: true }, ...extra });
  assert.equal(at({}), true);
  assert.equal(at({ remote: true }), false);
  assert.equal(at({ remote: true }, { settings: { keepRemote: false } }), true); // turned off in Settings
  assert.equal(at({ keepAwake: true }, { settings: { keepRemote: false } }), false); // your own mark always counts
  assert.equal(at({}, { onScreen: true }), false);
  assert.equal(at({ kind: 'shell' }), false);
  assert.equal(at({}, {}, { ...l, status: 'needs' }), false);
  assert.equal(at({}, {}, { ...l, status: 'working' }), false);
  assert.equal(at({}, {}, { ...l, lastActive: now - MIN }), false);
});

test('a crashed session is started again, waiting longer each time, then left alone', () => {
  const now = Date.now();
  assert.equal(retryDelay([], now), 2000);
  assert.equal(retryDelay([now - 5000], now), 10_000);
  assert.equal(retryDelay([now - 9000, now - 5000], now), 30_000);
  assert.equal(retryDelay([now - 9000, now - 5000, now - 1000], now), null);
  assert.equal(retryDelay([now - 60 * MIN, now - 50 * MIN, now - 40 * MIN], now), 2000); // old trouble is forgotten
});
