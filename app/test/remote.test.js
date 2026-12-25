// The phone page's server, over real HTTP. No Electron: remote.js only needs a few functions.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const os = require('node:os');
const { EventEmitter } = require('node:events');

// Phones reach it over Wi-Fi, but a test must not open a port to the network.
const { listen } = http.Server.prototype;
http.Server.prototype.listen = function (port, _host, cb) { return listen.call(this, 0, '127.0.0.1', cb); };

// No network address, so no QR code is drawn: its package isn't installed where CI runs these.
os.networkInterfaces = () => ({});

async function setup(t) {
  const calls = [];
  const handlers = {};
  const live = new Map([['up', { status: 'idle', buffer: '', cols: 80, rows: 24, proc: { write: (d) => calls.push(['write', d]), resize() {} } }]]);
  const ctx = {
    ipcMain: { handle: (n, f) => { handlers[n] = f; } }, bus: new EventEmitter(), live, send() {}, saveState() {}, settings: () => ({}), limits: () => ({}),
    app: { whenReady: () => new Promise(() => {}) }, appDir: path.join(__dirname, '..'), phoneSeen: 0,
    state: { sessions: [{ id: 'up', name: 'Up', project: 'C:\\p', kind: 'claude' }, { id: 'down', name: 'Down', project: 'C:\\p', kind: 'claude' }], settings: {} },
    bridge: { request: () => null, answer: (id, r, b) => { calls.push(['answer', id, r, b.action, b.message]); return true; } },
    typedInto: (id, d) => calls.push(['typed', id, d]),
    wakeSession: async (id) => { calls.push(['wake', id]); if (id !== 'down') throw new Error('no such session'); },
  };
  require('../lib/remote').init(ctx);
  t.after(() => handlers['phone:set'](null, false)); // first: a server left open would keep the run from ending
  const { port } = await handlers['phone:set'](null, true);
  const base = `http://127.0.0.1:${port}`;
  const cookie = `meta_phone=${ctx.state.phoneToken}`;
  const post = (p, body, headers = { cookie, 'x-meta': '1' }) => fetch(base + p, { method: 'POST', headers, body: JSON.stringify(body) }).then(async (r) => ({ code: r.status, ...(await r.json().catch(() => ({}))) }));
  return { ctx, calls, post, handlers, base };
}

test('a phone wakes a sleeping session, then types into it', async (t) => {
  const { post, calls, ctx } = await setup(t);
  assert.equal((await post('/api/input/down', { text: 'hi' })).code, 409); // asleep: nothing is typed blind
  assert.deepEqual(await post('/api/wake/down', {}), { code: 200, ok: true });
  assert.equal((await post('/api/wake/gone', {})).code, 409);
  assert.equal((await post('/api/input/up', { key: 'esc' })).code, 200);
  assert.deepEqual(calls, [['wake', 'down'], ['wake', 'gone'], ['typed', 'up', '\x1b']]);
  assert.ok(Date.now() - ctx.phoneSeen < 5000); // the PC stays up for someone who is on their phone
});

test('a reason for No goes along with the answer', async (t) => {
  const { post, calls } = await setup(t);
  await post('/api/answer/up', { request: 'r1', action: 'deny', message: 'use pnpm' });
  assert.deepEqual(calls, [['answer', 'up', 'r1', 'deny', 'use pnpm']]);
});

test('strangers and watch-only links can wake nothing', async (t) => {
  const { post, calls, handlers, ctx, base } = await setup(t);
  assert.equal((await post('/api/wake/down', {}, { 'x-meta': '1' })).code, 401);
  assert.equal((await post('/api/wake/down', {}, { cookie: `meta_phone=${ctx.state.phoneToken}` })).code, 403); // a form on another site can't add the header
  // The link holds the PC's network address; only its token matters here.
  const none = os.networkInterfaces;
  os.networkInterfaces = () => ({ lan: [{ family: 'IPv4', internal: false, address: '192.0.2.1' }] });
  const [link] = handlers['share:create'](null, 'down');
  os.networkInterfaces = none;
  const seen = ctx.phoneSeen;
  const r = await fetch(`${base}/api/wake/down?s=${link.split('/s/')[1]}`, { method: 'POST', headers: { 'x-meta': '1' } });
  assert.equal(r.status, 403);
  assert.equal(ctx.phoneSeen, seen); // and watching doesn't keep the PC awake
  assert.deepEqual(calls, []);
});
