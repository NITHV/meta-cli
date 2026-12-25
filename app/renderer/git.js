// Source control panel: stage, commit, branches, pull, push, discard with undo, and history.

export function init(ctx) {
  const { S, api, $, el, toast, svg, fmtAgo } = ctx;
  let g = null; // last status
  let timer;
  let tab = 'changes';

  const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
  const run = async (fn) => { try { await fn(); } catch (e) { toast(e.message); } };
  const schedule = () => { clearTimeout(timer); timer = setTimeout(refresh, 800); };

  async function refresh() {
    try { g = await api.gitStatus(); } catch { g = { repo: false }; }
    const n = g.files?.length;
    $('#gitSummary').textContent = !g.repo ? 'Not a git repository'
      : [g.branch || 'no branch', n ? `${n} changed` : 'clean', g.ahead && `${g.ahead} to push`, g.behind && `${g.behind} to pull`].filter(Boolean).join(' · ');
    if (!$('#gitView').hidden) render();
    renderSide();
    ctx.renderInspector();
  }

  const codeOf = (f, isStaged) => (f.conflict ? '!' : f.untracked ? 'U' : isStaged ? f.code[0] : f.code.slice(-1));
  const WORD = { '!': 'Conflict', U: 'New', A: 'Added', M: 'Modified', D: 'Deleted', R: 'Renamed' };
  const diffOf = (f, isStaged) => ({ path: f.path, load: async () => ({ ...await api.gitDiff(f.path, isStaged), meta: isStaged ? 'staged' : f.untracked ? 'new file' : 'not staged' }) });

  /** The sidebar: what changed, one click from its diff. Staging and committing happen in the panel. */
  const SIDE_MAX = 60;
  function renderSide() {
    const files = g.files || [];
    $('#openGit').textContent = files.length ? 'Review and commit' : 'Open';
    const diffs = files.map((f) => diffOf(f, f.staged && !f.unstaged));
    $('#gitSide').replaceChildren(...files.slice(0, SIDE_MAX).map((f, i) => {
      const code = codeOf(f, f.staged && !f.unstaged);
      const b = el('button', { className: 'row file', title: `${f.path}\n${WORD[code] || code}${f.staged ? ', staged' : ''}` },
        el('span', { className: 'name', textContent: ctx.base(f.path) }),
        el('span', { className: 'kind ' + ({ U: 'new', A: 'new', D: 'deleted', '!': 'deleted' }[code] || 'edited'), textContent: (WORD[code] || code).toLowerCase() }));
      b.onclick = () => ctx.openDiffs(diffs, i);
      return b;
    }));
    if (files.length > SIDE_MAX) $('#gitSide').append(el('div', { className: 'empty-list', textContent: `and ${files.length - SIDE_MAX} more` }));
  }

  function openPanel(which = 'changes') {
    ctx.openPanel('git', 'Source control', '');
    setTab(which);
    refresh().then(() => tab === 'changes' && $('#commitMsg').focus());
  }
  function setTab(t) {
    tab = t;
    for (const b of $('#gitTabs').children) b.classList.toggle('on', b.dataset.tab === t);
    $('#gitChanges').hidden = t !== 'changes';
    $('#gitLog').hidden = t !== 'history';
    if (t === 'history') renderLog();
  }

  function render() {
    const ok = !!g?.repo;
    for (const id of ['#gitTabs', '#commitMsg', '#gitActions', '#gitBranch', '#gitPull']) $(id).hidden = !ok;
    if (!ok) return $('#gitFiles').replaceChildren(el('p', { className: 'note', textContent: 'This folder is not a git repository. Ask Claude to run "git init" to start one.' }));
    $('#gitBranch .t').textContent = g.branch || 'Detached commit';
    $('#gitAhead').textContent = g.upstream ? (g.ahead || g.behind ? '' : 'Up to date') : g.branch ? 'Not on GitHub yet' : '';
    $('#gitPull').hidden = !g.upstream;
    $('#gitPull').textContent = g.behind ? `Pull ${g.behind}` : 'Pull';
    $('#gitPush').textContent = g.ahead ? `Push ${g.ahead}` : 'Push';
    $('#gitPush').disabled = !g.branch || (!!g.upstream && !g.ahead);
    const staged = g.files.filter((f) => f.staged);
    const open = g.files.filter((f) => f.unstaged || f.untracked);
    $('#gitFiles').replaceChildren(...[group('Staged', staged, true), group('Changes', open, false)].filter(Boolean));
    if (!g.files.length) $('#gitFiles').append(el('p', { className: 'note', textContent: 'Nothing to commit. The working tree is clean.' }));
    $('#gitCommit').disabled = !staged.length;
    $('#gitSuggest').disabled = !staged.length;
  }

  function group(title, files, isStaged) {
    if (!files.length) return null;
    const all = el('button', { className: 'link', textContent: isStaged ? 'Unstage all' : 'Stage all' });
    all.onclick = () => run(async () => { await (isStaged ? api.gitUnstage : api.gitStage)(files.map((f) => f.path)); refresh(); });
    const diffs = files.map((f) => diffOf(f, isStaged));
    return el('div', {}, el('div', { className: 'ggroup-title' }, el('span', { textContent: `${title} ${files.length}` }), all),
      ...files.map((f, i) => fileRow(f, isStaged, () => ctx.openDiffs(diffs, i))));
  }
  function fileRow(f, isStaged, onOpen) {
    const open = el('button', { className: 'gp', textContent: f.path, title: f.from ? `${f.path}\nRenamed from ${f.from}` : f.path });
    open.onclick = onOpen;
    const act = el('button', { className: 'gbtn', textContent: isStaged ? 'Unstage' : 'Stage' });
    act.onclick = () => run(async () => { await (isStaged ? api.gitUnstage : api.gitStage)([f.path]); refresh(); });
    const drop = isStaged || f.conflict ? null : el('button', { className: 'gbtn', textContent: 'Discard', title: 'Throw this change away (you can undo it)' });
    if (drop) drop.onclick = () => run(async () => {
      const token = await api.gitDiscard(f.path);
      refresh();
      toast(`Discarded changes to ${ctx.base(f.path)}`, { label: 'Undo', run: () => run(async () => { await api.gitUndiscard(token); refresh(); }) });
    });
    const code = codeOf(f, isStaged);
    const word = WORD[code] || code;
    return el('div', { className: 'grow-row' }, el('span', { className: 'gc', textContent: code, title: word }), open, drop, act);
  }

  // ------------------------------------------------------------ branches

  async function pickBranch() {
    if (!g?.repo) return toast('This folder is not a git repository');
    let list;
    try { list = await api.gitBranches(); } catch (e) { return toast(e.message); }
    const go = (name, create) => run(async () => { const b = await api.gitSwitch(name, create); toast(create ? `Created ${b}` : `Switched to ${b}`); refresh(); });
    ctx.F.openPicker({
      placeholder: 'Switch branch, or type a new name',
      items: list.map((b) => ({ label: b.name, hint: [b.current && 'current', b.subject, b.at && fmtAgo(b.at)].filter(Boolean).join(' · '), run: () => !b.current && go(b.name, false) })),
      fallback: (q) => ({ label: `Create branch "${q.trim().replace(/\s+/g, '-')}"`, hint: `from ${g.branch || 'this commit'}`, run: () => go(q, true) }),
    });
  }

  // ------------------------------------------------------------ history

  async function renderLog() {
    const box = $('#gitLog');
    const list = await api.gitLog(60).catch(() => []);
    if (!list.length) return box.replaceChildren(el('p', { className: 'note', textContent: 'No commits yet.' }));
    box.replaceChildren(...list.map((c) => {
      const files = el('div', { className: 'gl-files', hidden: true });
      const row = el('button', { className: 'gl-row', ariaExpanded: 'false', title: `${c.hash.slice(0, 10)}\n${new Date(c.at).toLocaleString()}` },
        el('span', { className: 'gl-s', textContent: c.subject }),
        ...c.refs.slice(0, 2).map((r) => el('span', { className: 'chip', textContent: r.replace(/^HEAD -> /, '') })),
        el('span', { className: 'gl-m', textContent: `${c.author} · ${fmtAgo(c.at)}` }));
      row.onclick = () => run(async () => {
        files.hidden = !files.hidden;
        row.setAttribute('aria-expanded', String(!files.hidden));
        if (files.hidden || files.childElementCount) return;
        const names = await api.gitCommitFiles(c.hash);
        const diffs = names.map((p) => ({ path: p, load: async () => ({ ...await api.gitCommitDiff(c.hash, p), meta: `${c.hash.slice(0, 7)} · ${c.subject}` }) }));
        files.replaceChildren(...names.map((p, i) => { const b = el('button', { className: 'gp', textContent: p, title: p }); b.onclick = () => ctx.openDiffs(diffs, i); return b; }));
        if (!names.length) files.append(el('p', { className: 'note', textContent: 'No file changes in this folder (a merge, or changes elsewhere in the repo).' }));
      });
      return el('div', {}, row, files);
    }));
  }

  // ------------------------------------------------------------ buttons

  const busy = (b, label, fn) => async () => {
    const was = b.textContent;
    b.disabled = true;
    b.textContent = label;
    try { await fn(); } catch (e) { toast(e.message); } finally { b.disabled = false; b.textContent = was; await refresh(); }
  };
  for (const b of $('#gitTabs').children) b.onclick = () => setTab(b.dataset.tab);
  $('#gitBranch').onclick = pickBranch;
  $('#gitPull').onclick = busy($('#gitPull'), 'Pulling…', async () => toast(await api.gitPull()));
  $('#gitPush').onclick = busy($('#gitPush'), 'Pushing…', async () => { await api.gitPush(); toast('Pushed'); });
  $('#gitSuggest').onclick = busy($('#gitSuggest'), 'Claude is writing…', async () => { $('#commitMsg').value = await api.gitSuggest(); });
  $('#gitCommit').onclick = () => run(async () => {
    const n = g.files.filter((f) => f.staged).length;
    await ctx.commit($('#commitMsg').value);
    $('#commitMsg').value = '';
    toast(`Committed ${plural(n, 'file')}`);
    refresh();
  });
  $('#commitMsg').onkeydown = (e) => { if (e.key === 'Enter' && e.ctrlKey) $('#gitCommit').click(); };

  return {
    schedule, refresh, open: openPanel, pickBranch,
    branch: () => (g?.repo ? g.branch : ''),
    commands: () => (g?.repo ? [
      { label: 'Switch or create a branch…', hint: g.branch, run: pickBranch },
      { label: 'Commit history', run: () => openPanel('history') },
      ...(g.upstream ? [{ label: 'Pull', hint: g.behind ? `${g.behind} new` : '', run: () => $('#gitPull').onclick() }] : []),
      { label: 'Push', hint: g.ahead ? `${g.ahead} to push` : '', run: () => $('#gitPush').onclick() },
    ] : []),
  };
}
