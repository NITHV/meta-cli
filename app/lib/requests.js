// What a session is asking for, in plain words. Claude Code's PermissionRequest hook carries the
// tool and its input; this turns that into one line Tando can show anywhere (sidebar, footer,
// request bar, Windows toast, phone), plus the reply that answers it. Pure functions, no Electron.
'use strict';

const oneLine = (s, max = 160) => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > max ? t.slice(0, max - 1) + '…' : t;
};
const fileName = (p) => String(p || '').split(/[\\/]/).pop();
const lineCount = (s) => (s ? String(s).replace(/\n$/, '').split('\n').length : 0);

/**
 * { kind, verb, subject, detail, code } where
 *   kind    'permission' | 'question' | 'plan'
 *   verb    "run", "edit": reads as "<session> wants to <verb> <subject>"
 *   subject short, one line
 *   detail  the whole thing, for the expanded view
 *   code    true when subject is code (shown in the mono face)
 */
function describe(tool, input = {}) {
  const i = input || {};
  switch (tool) {
    case 'Bash':
    case 'PowerShell':
      return { kind: 'permission', verb: 'run', subject: oneLine(i.command), detail: String(i.command ?? ''), note: oneLine(i.description), code: true };
    case 'Write':
      return { kind: 'permission', verb: 'write', subject: fileName(i.file_path), detail: `${i.file_path}\n\n${String(i.content ?? '')}`, note: `${lineCount(i.content)} lines`, code: true };
    case 'Edit':
      return { kind: 'permission', verb: 'edit', subject: fileName(i.file_path), detail: `${i.file_path}\n\n${prefix('- ', i.old_string)}\n${prefix('+ ', i.new_string)}`, note: `−${lineCount(i.old_string)} +${lineCount(i.new_string)}`, code: true };
    case 'MultiEdit':
    case 'NotebookEdit':
      return { kind: 'permission', verb: 'edit', subject: fileName(i.file_path || i.notebook_path), detail: String(i.file_path || i.notebook_path || ''), code: true };
    case 'Read':
      return { kind: 'permission', verb: 'read', subject: fileName(i.file_path), detail: String(i.file_path ?? ''), code: true };
    case 'WebFetch':
      return { kind: 'permission', verb: 'fetch', subject: oneLine(i.url), detail: `${i.url}\n\n${i.prompt ?? ''}`.trim(), code: true };
    case 'WebSearch':
      return { kind: 'permission', verb: 'search the web for', subject: oneLine(i.query), detail: String(i.query ?? '') };
    case 'AskUserQuestion': {
      const qs = Array.isArray(i.questions) ? i.questions : [];
      return { kind: 'question', verb: 'ask', subject: oneLine(qs[0]?.question || 'a question'), detail: qs.map((q) => q.question).join('\n'), questions: qs.map(cleanQuestion) };
    }
    case 'ExitPlanMode':
      return { kind: 'plan', verb: 'start on', subject: 'its plan', detail: String(i.plan ?? '') };
    default: {
      const mcp = /^mcp__(.+?)__(.+)$/.exec(String(tool || ''));
      const name = mcp ? `${mcp[2]} (${mcp[1].replace(/_/g, ' ')})` : String(tool || 'a tool');
      return { kind: 'permission', verb: 'use', subject: name, detail: safeJson(i) };
    }
  }
}
const prefix = (p, s) => String(s ?? '').split('\n').map((l) => p + l).join('\n');
const safeJson = (o) => { try { return JSON.stringify(o, null, 2).slice(0, 8000); } catch { return ''; } };
const cleanQuestion = (q) => ({
  question: String(q?.question ?? ''), header: String(q?.header ?? ''), multiSelect: !!q?.multiSelect,
  options: (Array.isArray(q?.options) ? q.options : []).map((o) => ({ label: String(o?.label ?? ''), description: String(o?.description ?? '') })),
});

/** "Run npm test", "Edit app.js": the few words that fit in a sidebar row or a toast. */
function shortLabel(d) {
  if (d.kind === 'question') return d.subject;
  if (d.kind === 'plan') return 'Plan ready for your OK';
  return oneLine(`${d.verb[0].toUpperCase()}${d.verb.slice(1)} ${d.subject}`, 90);
}

/** What "Always" would do, or null when Claude offers no such choice. */
function alwaysOption(suggestions) {
  const list = Array.isArray(suggestions) ? suggestions : [];
  if (!list.length) return null;
  const rules = list.filter((s) => s.type === 'addRules' && s.behavior === 'allow').flatMap((s) => s.rules || [])
    .map((r) => (r.ruleContent ? `${r.toolName}(${r.ruleContent})` : r.toolName));
  if (rules.length) return { label: 'Always', title: `Allow from now on in this project: ${rules.join(', ')}` };
  if (list.some((s) => s.type === 'setMode' && s.mode === 'acceptEdits')) return { label: 'All edits', title: 'Allow this and every file edit for the rest of the session' };
  const dirs = list.filter((s) => s.type === 'addDirectories').flatMap((s) => s.directories || []);
  if (dirs.length) return { label: 'Always', title: `Allow access to ${dirs.join(', ')} for the rest of the session` };
  return null;
}

/** One question with single-choice options can be answered with a button; anything else needs the terminal. */
const quickOptions = (d) => (d.kind === 'question' && d.questions.length === 1 && !d.questions[0].multiSelect ? d.questions[0].options : null);

/**
 * The PermissionRequest hook reply for an answer:
 *   { action: 'allow' | 'always' | 'deny', message?, option? }   option = label picked for a question
 * Returns null when the answer doesn't fit the request.
 */
function decisionFor(req, answer) {
  const d = describe(req.tool, req.input);
  let decision = null;
  if (answer.action === 'deny') {
    const why = String(answer.message || '').trim();
    // Claude sees this as a tool result, and rightly distrusts orders in those. These are the words Claude Code
    // itself uses for "No, and tell Claude what to do", so the reason counts as the user's.
    decision = { behavior: 'deny', message: why ? `The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file). To tell you how to proceed, the user said:\n${why}` : 'The user said no. Ask what they want instead.' };
    if (!why) decision.interrupt = true; // same as Esc in the terminal: stop and wait
  } else if (d.kind === 'question') {
    const opts = quickOptions(d);
    if (!opts?.some((o) => o.label === answer.option)) return null;
    decision = { behavior: 'allow', updatedInput: { ...req.input, answers: { [d.questions[0].question]: answer.option } } };
  } else if (answer.action === 'always') {
    if (!alwaysOption(req.suggestions)) return null;
    decision = { behavior: 'allow', updatedPermissions: req.suggestions };
  } else if (answer.action === 'allow') decision = { behavior: 'allow' };
  if (!decision) return null;
  return { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision } };
}

/** What a command could do that is hard to take back, in a few words, or ''. A hint for the reader, not a
 *  guard: it flags the common ones so a git push doesn't look like an npm test. */
const START = '(?:^|[;&|\\n({`"\']|\\b(?:sudo|xargs|exec|then|do|-exec|-c|/c|-command)\\s)\\s*(?:-\\S+\\s+)*';
const cmdIs = (re) => new RegExp(START + '(?:' + re + ')', 'i');
const GIT = 'git\\s+(?:-[cC]\\s+\\S+\\s+|-\\S+\\s+)*';
const RISKS = [
  [new RegExp('\\b(?:curl|wget|iwr|irm|invoke-webrequest|invoke-restmethod)\\b[^;&\\n]*\\|\\s*(?:sudo\\s+)?(?:sh|bash|zsh|iex|invoke-expression|python3?|node)\\b', 'i'), 'Runs a script from the internet'],
  [cmdIs(GIT + 'push\\b[^;&|\\n]*\\s(?:--force\\S*|-f|--delete|-d|--mirror|\\+\\S+)(?=\\s|$)'), 'Rewrites or deletes work on the remote'],
  [cmdIs(GIT + 'push\\b'), 'Pushes to the remote'],
  [cmdIs(GIT + '(?:reset\\b[^;&|\\n]*--hard|clean\\b|restore\\b|checkout\\s+(?:\\S+\\s+)?(?:--\\s|\\.(?=\\s|$))|stash\\s+(?:drop|clear))'), 'Throws away local changes'],
  [cmdIs(GIT + 'branch\\b[^;&|\\n]*\\s(?:-D|--delete|-d)\\b'), 'Deletes a branch'],
  [cmdIs('(?:rm|rmdir|rd|del|erase|ri|remove-item|unlink|shred|rimraf|npx\\s+rimraf)(?=\\s|$)'), 'Deletes files'],
  [/\bfind\b[^;&|\n]*\s-delete\b/i, 'Deletes files'],
  [cmdIs('(?:npm|pnpm|yarn|cargo|twine)\\s+(?:publish|upload)\\b'), 'Publishes a package'],
  [cmdIs('gh\\s+pr\\s+merge\\b'), 'Merges a pull request'],
  [cmdIs('gh\\s+release\\s+(?:create|upload|edit)\\b'), 'Publishes a release'],
  [cmdIs('gh\\s+\\S+\\s+delete\\b'), 'Deletes something on GitHub'],
  [cmdIs('(?:kubectl|oc|helm)\\s[^;&|\\n]*\\b(?:delete|uninstall|drain)\\b'), 'Deletes from the cluster'],
  [cmdIs('(?:terraform|tofu|pulumi)\\s[^;&|\\n]*\\b(?:apply|destroy|up)\\b'), 'Changes real infrastructure'],
  [cmdIs('docker\\s+(?:\\S+\\s+)?(?:rm|rmi|prune)\\b'), 'Deletes containers, images or volumes'],
  [cmdIs('(?:npx\\s+)?(?:vercel|netlify|firebase|fly|wrangler)\\b[^;&|\\n]*(?:--prod\\b|\\bdeploy\\b)'), 'Deploys'],
  [cmdIs('(?:taskkill|kill|pkill|killall|stop-process|shutdown|restart-computer|stop-computer)\\b'), 'Stops programs or the PC'],
];
const RUNS_TEXT = /\b(?:bash|sh|zsh|pwsh|powershell|cmd|eval|ssh|iex)(?:\.exe)?\b/i; // here a quoted string is a command too
function riskOf(tool, input) {
  if (tool !== 'Bash' && tool !== 'PowerShell') return '';
  const cmd = String(input?.command || '');
  // Words inside quotes are usually just text: a commit message about "git push" pushes nothing.
  const text = RUNS_TEXT.test(cmd) ? cmd : cmd.replace(/"(?:[^"\\]|\\.)*"|'[^']*'/g, (q) => (/\$\(|`/.test(q) && q[0] === '"' ? q : ' _ '));
  return RISKS.find(([re]) => re.test(text))?.[1] || '';
}

/** Both sides of an edit, so it can be shown as a real diff. */
function sidesOf(tool, i = {}) {
  if (tool === 'Edit') return { before: String(i.old_string ?? '').slice(0, 60_000), after: String(i.new_string ?? '').slice(0, 60_000) };
  if (tool === 'Write') return { before: null, after: String(i.content ?? '').slice(0, 200_000) };
  return null;
}

/** Is Claude's first-start question about the folder the last thing on the screen? */
function atTrustPrompt(output) {
  const tail = plainText(String(output || '').slice(-6000)).replace(/\s+/g, ' ').trim().slice(-400);
  return /trust this folder/i.test(tail) && /(?:enter to confirm|esc to (?:cancel|exit))\W*$/i.test(tail);
}

/** What the window and the phone get to see of a pending request. */
function publicRequest(req, root = '') {
  const d = describe(req.tool, req.input);
  // Files read better from the project root. Commands stay exactly as they will run.
  if (root && /^(Write|Edit|MultiEdit|NotebookEdit|Read)$/.test(req.tool) && d.detail.toLowerCase().startsWith(root.toLowerCase())) d.detail = d.detail.slice(root.length).replace(/^[\\/]+/, '');
  return {
    id: req.id, at: req.at, tool: req.tool, kind: d.kind, verb: d.verb, subject: d.subject, note: d.note || '',
    detail: d.detail.slice(0, 20_000), code: !!d.code, label: shortLabel(d),
    risk: riskOf(req.tool, req.input), sides: sidesOf(req.tool, req.input),
    always: alwaysOption(req.suggestions), options: quickOptions(d), fromSubagent: !!req.agent,
  };
}

/** Commands that only look at things: no point snapshotting the project around them. */
const READ_ONLY = new Set(['ls', 'dir', 'cat', 'head', 'tail', 'wc', 'pwd', 'echo', 'rg', 'grep', 'which', 'where', 'whoami', 'date', 'sleep', 'du', 'df', 'stat', 'file', 'tree', 'ps', 'type', 'env', 'printenv',
  'get-childitem', 'get-content', 'select-string', 'get-location', 'test-path', 'get-process']);
const READ_ONLY_GIT = new Set(['status', 'log', 'diff', 'show', 'rev-parse', 'blame', 'ls-files', 'remote', 'describe', 'shortlog', 'grep']);
function isReadOnlyCommand(cmd) {
  const c = String(cmd || '').replace(/\b2>\s*(&1|\/dev\/null|\$null)|[12]?>\s*\/dev\/null/g, '');
  if (!c.trim() || /[>`]|\$\(/.test(c)) return false;
  return c.split(/&&|\|\||[;|\n]/).map((p) => p.trim()).filter(Boolean).every((part) => {
    const w = part.split(/\s+/);
    const name = w[0].toLowerCase();
    if (name === 'cd') return true;
    if (name === 'git') { const sub = w.slice(1).find((x) => !x.startsWith('-')); return READ_ONLY_GIT.has(sub); }
    return READ_ONLY.has(name);
  });
}

const plainText = (s) => s.replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, '').replace(/\x1b\[[0-9;:?<>=]*[ -/]*[@-~]/g, ' ');
/** The number next to "No" in the prompt Claude last drew. It moves: some prompts have two kinds of yes, some three.
 *  Terminal output moves the cursor instead of writing spaces, so control codes count as gaps. */
function noKey(output) {
  const text = plainText(String(output || '').slice(-12_000));
  const start = text.lastIndexOf('1.');
  return /([2-9])\.\s+No\b/.exec(start < 0 ? '' : text.slice(start))?.[1] || '';
}

module.exports = { noKey, riskOf, atTrustPrompt, describe, shortLabel, alwaysOption, quickOptions, decisionFor, publicRequest, isReadOnlyCommand, oneLine };
