// A stand-in for Claude Code, for testing Tando without an account or tokens. It reads the same
// --settings file and fires the same hooks, in the order recorded from Claude Code 2.1.358.
// Type into it:
//   run <command>          asks for permission, then really runs the command
//   write <file> <text>    edits a file (no question asked)
//   edit <file> <text>     asks first
//   question / plan        the two other kinds of request
//   limit                  ends the turn on a usage limit
//   work                   stays busy until Esc
//   crash                  dies in the middle of it, with an error code
//   anything else          answers and stops
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { execSync, exec } = require('node:child_process');

const arg = (n) => { const i = process.argv.indexOf(n); return i < 0 ? '' : process.argv[i + 1]; };
if (process.argv.includes('--version')) { console.log('2.1.358 (Claude Code)'); process.exit(0); }
const settings = arg('--settings') ? JSON.parse(fs.readFileSync(arg('--settings'), 'utf8')) : {};
let n = 0;
let title = '';

async function fire(event, extra = {}, signal) {
  const url = settings.hooks?.[event]?.[0]?.hooks?.[0]?.url;
  if (!url) return null;
  try {
    const r = await fetch(url, { method: 'POST', signal, body: JSON.stringify({ hook_event_name: event, session_id: arg('--session-id'), cwd: process.cwd(), ...extra }) });
    const t = await r.text();
    return t ? JSON.parse(t).hookSpecificOutput?.decision || null : null;
  } catch { return null; }
}
let used = 12;
function statusLine() {
  if (!settings.statusLine) return;
  const now = Math.floor(Date.now() / 1000);
  const child = exec(settings.statusLine.command, () => {});
  child.stdin.end(JSON.stringify({
    session_name: title, model: { id: 'claude-opus-5-6', display_name: 'Opus 5.6' }, context_window: { used_percentage: (used += 7), context_window_size: 1_000_000 },
    rate_limits: { five_hour: { used_percentage: 41, resets_at: now + 2 * 3600 }, seven_day: { used_percentage: 23, resets_at: now + 4 * 86400 } },
  }));
}

let onKey = null; // set while a question is on screen
let cancel = null; // set while busy
const say = (s) => process.stdout.write(s.replace(/\n/g, '\r\n'));
const prompt = () => say('\n\x1b[90m────────────────────────\x1b[0m\n> ');

/** Claude's own prompt and the PermissionRequest hook run side by side; the first answer wins. */
async function permission(tool, input, suggestions, options) {
  const ac = new AbortController();
  const hook = fire('PermissionRequest', { tool_name: tool, tool_input: input, permission_suggestions: suggestions }, ac.signal);
  say(`\n Do you want to proceed?\n${options.map((o, i) => ` ${i + 1}. ${o}`).join('\n')}\n`);
  const typed = new Promise((resolve) => { onKey = (k) => { if (/^[1-9]$/.test(k)) resolve({ key: Number(k) }); if (k === '\r') resolve({ key: 1 }); if (k === '\x1b') resolve({ key: 0 }); }; });
  const first = await Promise.race([typed, hook.then((d) => (d ? { d } : new Promise(() => {})))]);
  onKey = null;
  return first.d || (first.key === 0 || first.key === options.length ? { behavior: 'deny', interrupt: true } : { behavior: 'allow' });
}

async function tool(name, input, ask, act) {
  const id = `toolu_${++n}`;
  await fire('PreToolUse', { tool_name: name, tool_input: input, tool_use_id: id });
  if (ask) {
    const d = await permission(name, input, ask.suggestions, ask.options);
    if (d.behavior === 'deny') {
      if (d.interrupt) { say('\n Interrupted. What should Claude do instead?\n'); await fire('Interrupt', { source: 'user' }); return null; }
      say(`\n You said: ${d.message}\n`);
      return { said: d.message };
    }
    if (d.updatedInput?.answers) say(`\n You picked: ${Object.values(d.updatedInput.answers).join(', ')}\n`);
    if (d.updatedPermissions) say('\n Rule saved.\n');
  }
  let ok = true;
  try { act?.(); } catch { ok = false; }
  await fire(ok ? 'PostToolUse' : 'PostToolUseFailure', { tool_name: name, tool_input: input, tool_use_id: id });
  return {};
}

async function turn(text) {
  const [verb, file, ...rest] = text.trim().split(/\s+/);
  title ||= { run: 'Run a command', edit: 'Edit a file', write: 'Write a file', question: 'Pick a database', plan: 'Plan rate limits' }[verb] || text.slice(0, 30);
  await fire('UserPromptSubmit', { prompt: text });
  statusLine();
  say('\n');
  const command = text.trim().slice(4);
  if (verb === 'crash') process.exit(3);
  const put = () => { fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true }); fs.writeFileSync(path.resolve(file), rest.join(' ').replace(/\\n/g, '\n') + '\n'); };
  let r = {};
  if (verb === 'run') {
    say(` Bash(${command})\n`);
    r = await tool('Bash', { command }, { suggestions: [{ type: 'addRules', behavior: 'allow', destination: 'localSettings', rules: [{ toolName: 'Bash', ruleContent: `${command.split(' ').slice(0, 2).join(' ')} *` }] }], options: ['Yes', 'Yes, and don\'t ask again', 'No'] }, () => execSync(command, { stdio: 'ignore' }));
  } else if (verb === 'write') r = await tool('Write', { file_path: path.resolve(file), content: rest.join(' ') }, null, put);
  else if (verb === 'edit') {
    const old = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trimEnd() : '';
    r = await tool('Edit', { file_path: path.resolve(file), old_string: old, new_string: rest.join(' ').replace(/\\n/g, '\n') }, { suggestions: [{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }], options: ['Yes', 'Yes, allow all edits', 'No'] }, put);
  } else if (verb === 'question') {
    r = await tool('AskUserQuestion', { questions: [{ question: 'Which database should the parcel history use?', header: 'Database', multiSelect: false, options: [{ label: 'SQLite', description: 'One file, nothing to run' }, { label: 'Postgres', description: 'A server, better for many writers' }] }] }, { suggestions: [], options: ['SQLite', 'Postgres', 'Something else'] });
  } else if (verb === 'plan') {
    r = await tool('ExitPlanMode', { plan: '# Rate limits\n\n1. Add a token bucket per API key\n2. Answer 429 with `Retry-After`\n3. Test the burst and the refill\n' }, { suggestions: [], options: ['Yes, and accept edits', 'Yes, ask me each time', 'No, keep planning'] });
  } else if (verb === 'limit') { say(' You\'ve hit your session limit\n'); await fire('StopFailure', { error: 'rate_limit' }); return; } else if (verb === 'work') {
    say(' Thinking… (esc to interrupt)\n');
    await new Promise((resolve) => { cancel = resolve; });
    cancel = null;
    say(' Interrupted\n');
    await fire('Interrupt', { source: 'user' });
    return;
  }
  if (!r) return; // interrupted: no Stop
  say(' Done. All good.\n');
  await fire('Stop', { last_assistant_message: 'Done. All good.' });
}

say(`\x1b[1mFake Claude Code\x1b[0m\n ${process.cwd()}\n See https://example.com/docs\n`);
statusLine();
prompt();
say('\x1b[?2004h'); // bracketed paste, like the real one
process.stdin.setRawMode?.(true);
process.stdin.setEncoding('utf8');
let line = '';
let busy = false;
process.stdin.on('data', async (data) => {
  data = data.replace(/\x1b\[200~([\s\S]*?)\x1b\[201~/g, (_m, t) => t.replace(/\r/g, '\n')); // a paste is one message
  if (onKey) return onKey(data);
  if (data === '\x1b') return cancel?.();
  if (data === '\x03') { await fire('SessionEnd'); process.exit(0); }
  if (busy) return;
  for (const part of data.split(/(\r)/)) {
    if (part !== '\r') { line += part; say(part); continue; }
    const text = line;
    line = '';
    if (!text.trim()) continue;
    busy = true;
    await turn(text);
    busy = false;
    prompt();
  }
});
