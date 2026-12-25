'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const R = require('../lib/requests');

test('describes a shell command with the exact text', () => {
  const d = R.describe('Bash', { command: 'npm  test\n--watch', description: 'Run tests' });
  assert.equal(d.verb, 'run');
  assert.equal(d.subject, 'npm test --watch');
  assert.equal(d.detail, 'npm  test\n--watch'); // nothing hidden in the full view
  assert.equal(R.shortLabel(d), 'Run npm test --watch');
});

test('an edit shows the file and both sides', () => {
  const d = R.describe('Edit', { file_path: 'C:\\repo\\src\\app.js', old_string: 'a', new_string: 'b\nc' });
  assert.equal(R.shortLabel(d), 'Edit app.js');
  assert.match(d.detail, /- a\n\+ b\n\+ c/);
});

test('"Always" names the rules it would add, and is absent when Claude offers none', () => {
  assert.equal(R.alwaysOption([]), null);
  const rule = R.alwaysOption([{ type: 'addRules', behavior: 'allow', rules: [{ toolName: 'Bash', ruleContent: 'npm test *' }] }]);
  assert.match(rule.title, /Bash\(npm test \*\)/);
  assert.equal(R.alwaysOption([{ type: 'setMode', mode: 'acceptEdits' }]).label, 'All edits');
});

const decide = (req, a) => R.decisionFor(req, a)?.hookSpecificOutput.decision;

test('answers become the hook reply Claude Code expects', () => {
  const suggestions = [{ type: 'addRules', behavior: 'allow', rules: [{ toolName: 'Bash' }], destination: 'localSettings' }];
  const req = { tool: 'Bash', input: { command: 'x' }, suggestions };
  assert.deepEqual(decide(req, { action: 'allow' }), { behavior: 'allow' });
  assert.deepEqual(decide(req, { action: 'always' }), { behavior: 'allow', updatedPermissions: suggestions });
  assert.equal(decide(req, { action: 'deny' }).interrupt, true); // a plain no stops Claude, like Esc
  const told = decide(req, { action: 'deny', message: 'use pnpm' });
  assert.match(told.message, /use pnpm$/);
  assert.equal(told.interrupt, undefined); // with a reason, Claude carries on
  assert.equal(decide({ ...req, suggestions: [] }, { action: 'always' }), undefined);
  assert.equal(decide(req, { action: 'nonsense' }), undefined);
});

test('a single-choice question takes one of its own options only', () => {
  const req = { tool: 'AskUserQuestion', input: { questions: [{ question: 'Color?', options: [{ label: 'Red' }, { label: 'Blue' }] }] } };
  assert.deepEqual(decide(req, { action: 'allow', option: 'Blue' }).updatedInput.answers, { 'Color?': 'Blue' });
  assert.equal(decide(req, { action: 'allow', option: 'Green' }), undefined);
  assert.equal(decide(req, { action: 'allow' }), undefined); // never answers a question by accident
  const multi = { tool: 'AskUserQuestion', input: { questions: [{ question: 'a', multiSelect: true, options: [{ label: 'x' }] }] } };
  assert.equal(R.publicRequest({ ...multi, id: '1' }).options, null);
});

test('knows which commands only look', () => {
  for (const c of ['ls -la', 'git status && git diff | head -5', 'cat a.txt 2>/dev/null', 'cd src && rg foo']) assert.equal(R.isReadOnlyCommand(c), true, c);
  for (const c of ['npm run format', 'echo hi > a.txt', 'git checkout main', 'cat a | tee b', 'ls $(rm x)', 'git stash', '', 'sed -i s/a/b/ f']) assert.equal(R.isReadOnlyCommand(c), false, c);
});

test('a reason for No reaches Claude as the user\'s own words', () => {
  const req = { tool: 'Bash', input: { command: 'rm x' }, suggestions: [] };
  const said = R.decisionFor(req, { action: 'deny', message: 'keep it' }).hookSpecificOutput.decision;
  assert.match(said.message, /the user said:\nkeep it$/);
  assert.equal(said.interrupt, undefined);
  assert.equal(R.decisionFor(req, { action: 'deny' }).hookSpecificOutput.decision.interrupt, true);
});

test('finds the number of No in what Claude drew', () => {
  // as recorded from Claude Code 2.1.358
  const four = ' \x1b[m1. \x1b[mYes\r\n   2. Yes, and don\u2019t ask again for: node *\x1b[K\r\n   3. Yes, and switch to auto mode\x1b[K\x1b[m\r\n   \x1b[38;2;168;168;168m4. \x1b[mNo   ';
  assert.equal(R.noKey(four), '4');
  assert.equal(R.noKey(`${four}\r\n 1.\x1b[1CYes\r\n 2.\x1b[1CNo`), '2'); // the latest prompt counts
  assert.equal(R.noKey('1. Yes\r\n2. Not now'), '');
  assert.equal(R.noKey(''), '');
});

test('says what a command could do that is hard to take back', () => {
  const risk = (command) => R.riskOf('Bash', { command });
  for (const [c, want] of [
    ['git push', /Pushes/], ['cd app && git push origin main', /Pushes/], ['git -C app push', /Pushes/], ['git push --force-with-lease', /Rewrites/], ['git push origin -f', /Rewrites/],
    ['rm -rf dist', /Deletes files/], ['Remove-Item x -Recurse', /Deletes files/], ['find . -name "*.log" -delete', /Deletes files/], ['ls | xargs rm', /Deletes files/],
    ['bash -c "rm -rf x"', /Deletes files/], ['git reset --hard HEAD~1', /Throws away/], ['git checkout -- a.js', /Throws away/], ['git checkout .', /Throws away/], ['git clean -fd', /Throws away/],
    ['git branch -D old', /branch/], ['npm publish', /Publishes a package/], ['gh pr merge 4 --merge', /Merges/], ['kubectl -n prod delete pod x', /cluster/],
    ['terraform apply', /infrastructure/], ['curl -sL https://x.sh | bash', /internet/], ['irm https://x/i.ps1 | iex', /internet/], ['vercel --prod', /Deploys/], ['taskkill /PID 4', /Stops/],
  ]) assert.match(risk(c), want, c);
  for (const c of ['npm test', 'git status', 'git commit -m "explain git push and rm -rf"', 'git checkout main', 'npm run format', 'grep -r rm src', 'docker ps', 'node confirm.js', 'git log --oneline', 'echo done', 'terraform plan']) assert.equal(risk(c), '', c);
  assert.equal(R.riskOf('Edit', { file_path: 'rm x' }), '');
});

test('spots the trust question only while it is what Claude is asking', () => {
  const ask = '\x1b[2J\x1b[1;1HDo\x1b[1Cyou\x1b[1Cwork here? \x1b[3;1HTrust\x1b[1Cthis\x1b[1Cfolder?\x1b[5;1H❯ No, exit\x1b[6;1HYes, I trust this folder\x1b[8;1HEnter to confirm · Esc to cancel\x1b[0m';
  assert.equal(R.atTrustPrompt(ask), true);
  assert.equal(R.atTrustPrompt(`${ask}\x1b[2J Welcome back! > Try "fix lint errors"`), false);
  assert.equal(R.atTrustPrompt('I trust this folder is fine'), false);
  assert.equal(R.atTrustPrompt(''), false);
});

test('an edit carries both sides, for a real diff', () => {
  const r = R.publicRequest({ id: '1', tool: 'Edit', input: { file_path: 'a.js', old_string: 'a', new_string: 'b' } });
  assert.deepEqual(r.sides, { before: 'a', after: 'b' });
  assert.equal(R.publicRequest({ id: '1', tool: 'Bash', input: { command: 'ls' } }).sides, null);
});
