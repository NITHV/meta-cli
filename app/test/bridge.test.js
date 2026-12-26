// The bridge over real HTTP, the way Claude Code calls it.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { exec } = require('node:child_process');
const { createBridge, newer } = require('../lib/bridge');

const TAB = 'tab-1';
async function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tando-bridge-'));
  const log = [];
  let status = 'idle';
  const b = createBridge({
    userData: dir, appDir: dir, cleanEnv: () => process.env, isLive: (t) => t === TAB, statusOf: () => status,
    setStatus: (_t, s, extra = {}) => { status = s; log.push([s, extra.message || '']); },
    trackChange: (_t, file, when) => log.push([when, file]),
    shellBefore: async () => ({ tree: 'x' }), shellAfter: async (_t, _s, cmd) => log.push(['shell', cmd]),
    onConversation: (_t, id) => log.push(['conversation', id]), onMeta: (_t, m) => log.push(['meta', m]), onLimits: (_t, l) => log.push(['limits', l]),
  });
  await b.start();
  t.after(() => { b.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const settings = JSON.parse(fs.readFileSync(b.settingsFor(TAB, dir), 'utf8'));
  const url = settings.hooks.Stop[0].hooks[0].url;
  const post = (body, u = url) => fetch(u, { method: 'POST', body: JSON.stringify(body) }).then(async (r) => ({ code: r.status, text: await r.text() }));
  const ev = (name, extra = {}) => post({ hook_event_name: name, ...extra });
  const until = async (f) => { for (let i = 0; i < 100; i++) { const v = f(); if (v) return v; await new Promise((r) => setTimeout(r, 10)); } throw new Error('timed out'); };
  return { b, log, ev, post, url, until, status: () => status, settings };
}
const BASH = { tool_name: 'Bash', tool_input: { command: 'npm test' }, tool_use_id: 't1' };

test('holds a permission request and answers it from Tando', async (t) => {
  const { b, ev, until, status, log } = await setup(t);
  await ev('UserPromptSubmit', { prompt: 'go' });
  const asked = ev('PermissionRequest', BASH);
  const req = await until(() => b.request(TAB));
  assert.equal(status(), 'needs');
  assert.equal(log.at(-1)[1], 'Run npm test');
  assert.equal(b.answer(TAB, 'some-older-request', { action: 'allow' }), false); // a stale button does nothing
  assert.equal(b.answer(TAB, req.id, { action: 'allow' }), true);
  assert.equal(JSON.parse((await asked).text).hookSpecificOutput.decision.behavior, 'allow');
  assert.equal(status(), 'working'); // at once, not when the command ends
  assert.equal(b.answer(TAB, req.id, { action: 'deny' }), false);
});

test('answering in the terminal wins, and releases the request with no decision', async (t) => {
  const { b, ev, until, status } = await setup(t);
  await ev('UserPromptSubmit');
  const asked = ev('PermissionRequest', BASH);
  await until(() => b.request(TAB));
  b.typed(TAB, 'x'); // an ordinary key is not an answer
  assert.ok(b.request(TAB));
  b.typed(TAB, '1');
  assert.equal((await asked).text, '');
  assert.equal(b.request(TAB), null);
  assert.equal(status(), 'working');
});

test('choosing No in the terminal does not show the session as working', async (t) => {
  const { b, ev, until, status } = await setup(t);
  for (const [key, extra, want] of [['3', {}, 'idle'], ['2', {}, 'idle'], ['2', { permission_suggestions: [{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }] }, 'working']]) {
    await ev('UserPromptSubmit');
    const asked = ev('PermissionRequest', { ...BASH, ...extra });
    await until(() => b.request(TAB));
    b.typed(TAB, key);
    await asked;
    assert.equal(status(), want, `key ${key}`);
  }
});

test('a message queued while a request is open does not lose the request', async (t) => {
  const { b, ev, until, status } = await setup(t);
  const asked = ev('PermissionRequest', BASH);
  const req = await until(() => b.request(TAB));
  await ev('UserPromptSubmit', { prompt: 'and then this' });
  assert.equal(b.request(TAB)?.id, req.id);
  assert.equal(status(), 'needs');
  b.answer(TAB, req.id, { action: 'allow' });
  await asked;
});

test('two requests at once: the second shows after the first', async (t) => {
  const { b, ev, until, status } = await setup(t);
  await ev('UserPromptSubmit');
  const one = ev('PermissionRequest', BASH);
  await until(() => b.request(TAB));
  const two = ev('PermissionRequest', { tool_name: 'Bash', tool_input: { command: 'npm run build' }, agent_id: 'sub' });
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(b.request(TAB).subject, 'npm test');
  b.answer(TAB, b.request(TAB).id, { action: 'allow' });
  await one;
  assert.equal(b.request(TAB).subject, 'npm run build');
  assert.equal(status(), 'needs');
  await ev('PostToolUse', { tool_name: 'Bash', tool_input: { command: 'npm run build' } }); // approved in the terminal
  await two;
  assert.equal(status(), 'working');
});

test('Esc, a late tool result and a background subagent leave the right status', async (t) => {
  const { ev, status } = await setup(t);
  await ev('UserPromptSubmit');
  await ev('Interrupt', { source: 'user' });
  assert.equal(status(), 'idle');
  await ev('PostToolUseFailure', { ...BASH, is_interrupt: true });
  assert.equal(status(), 'idle');
  await ev('UserPromptSubmit');
  await ev('Stop', { last_assistant_message: 'All good' });
  await ev('PreToolUse', { tool_name: 'Read', tool_input: {}, agent_id: 'bg' });
  assert.equal(status(), 'done');
  await ev('Notification', { notification_type: 'idle_prompt', message: 'waiting for your input' });
  assert.equal(status(), 'done');
});

test('a usage limit asks for you and says why', async (t) => {
  const { ev, status, log } = await setup(t);
  await ev('UserPromptSubmit');
  await ev('StopFailure', { error: 'rate_limit' });
  assert.equal(status(), 'needs');
  assert.match(log.at(-1)[1], /usage limit/);
});

test('edits and shell commands reach the change tracker; read-only commands do not', async (t) => {
  const { ev, log } = await setup(t);
  await ev('PreToolUse', { tool_name: 'Edit', tool_input: { file_path: 'a.js' } });
  await ev('PostToolUse', { tool_name: 'Edit', tool_input: { file_path: 'a.js' } });
  await ev('PreToolUse', BASH);
  await ev('PostToolUse', BASH);
  await ev('PreToolUse', { ...BASH, tool_input: { command: 'git status' }, tool_use_id: 't2' });
  await ev('PostToolUse', { ...BASH, tool_input: { command: 'git status' }, tool_use_id: 't2' });
  assert.deepEqual(log.filter(([k]) => ['pre', 'post', 'shell'].includes(k)), [['pre', 'a.js'], ['post', 'a.js'], ['shell', 'npm test']]);
});

test('status line: model, context, title and real limits', async (t) => {
  const { post, url, log } = await setup(t);
  await post({ model: { id: 'm', display_name: 'Haiku 5.5' }, session_name: 'Fix login', context_window: { used_percentage: 18, context_window_size: 1e6 }, rate_limits: { five_hour: { used_percentage: 6, resets_at: 1798228800 } } }, url.replace('/claude?', '/statusline?'));
  const meta = log.find(([k]) => k === 'meta')[1];
  assert.equal(meta.modelName, 'Haiku 5.5');
  assert.equal(meta.context, 18);
  assert.equal(meta.title, 'Fix login');
  assert.deepEqual(log.find(([k]) => k === 'limits')[1], { five_hour: { used: 6, resetsAt: 1798228800000 } });
});

test('refuses a wrong key, and never holds Claude up over bad input', async (t) => {
  const { post, url } = await setup(t);
  assert.equal((await post({}, url.replace(/k=\w+/, 'k=' + 'f'.repeat(32)))).code, 403);
  assert.equal((await fetch(url, { method: 'POST', body: 'not json' })).status, 400);
  assert.equal((await post({ hook_event_name: 'SomethingNew' })).code, 200);
  assert.equal((await post({ hook_event_name: 'PermissionRequest', ...BASH }, url.replace(TAB, 'closed-tab'))).text, '');
});

test('version gate', () => {
  assert.equal(newer([2, 1, 358], [2, 1, 335]), true);
  assert.equal(newer([2, 1, 335], [2, 1, 335]), true);
  assert.equal(newer([2, 0, 999], [2, 1, 335]), false);
});

test('follows the tab to a new conversation after /clear, but not into a subagent', async (t) => {
  const { ev, log } = await setup(t);
  await ev('UserPromptSubmit', { session_id: 'new-one' });
  await ev('PreToolUse', { tool_name: 'Read', tool_input: {}, session_id: 'sub', agent_id: 'a1' });
  await ev('SessionEnd', { session_id: 'old-one', reason: 'clear' }); // arrives late: about the one that ended
  assert.deepEqual(log.filter(([k]) => k === 'conversation').map(([, v]) => v), ['new-one']);
});

test('hears of /clear before the next prompt', { skip: process.platform !== 'win32' }, async (t) => {
  const { log, settings } = await setup(t);
  const [{ matcher, hooks: [hook] }] = settings.hooks.SessionStart;
  assert.match('clear', new RegExp(`^(${matcher})$`));
  assert.equal(hook.type, 'command'); // Claude Code ignores HTTP hooks for this event
  const out = await new Promise((resolve, reject) => {
    const child = exec(hook.command, (e, stdout) => (e ? reject(e) : resolve(stdout)));
    child.stdin.end(JSON.stringify({ hook_event_name: 'SessionStart', source: 'clear', session_id: 'new-one' }));
  });
  assert.equal(out, ''); // anything printed would be added to Claude's context
  assert.deepEqual(log.filter(([k]) => k === 'conversation'), [['conversation', 'new-one']]);
});
