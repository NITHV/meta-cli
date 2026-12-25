// Review: every diff in Tando opens here, as one item of a list you can step through. Mark files
// as reviewed, comment on lines, and send all comments to Claude in one message.

const MONO = '"JetBrains Mono Variable", "Cascadia Mono", Consolas, monospace';

export function init(ctx) {
  const { S, api, $, el, toast, store, base, svg } = ctx;
  let editor = null;
  let items = []; // [{ path, load, key?, stamp? }]: what "next" and "previous" step through
  let at = 0;
  let shown = null; // { path, session } of the diff on screen
  let comments = []; // { path, line, code, text, session }
  let zone = null; // the open comment box: { id, input }
  let marks = [];
  let hover = [];
  let whole = null; // a new file: how many lines it has

  // ------------------------------------------------------------ reviewed marks (per session and file, until it changes again)

  const reviewed = store.get('meta.reviewed', {});
  const isReviewed = (key, stamp) => !!key && reviewed[key] >= stamp;
  function setReviewed(key, on) {
    if (on) reviewed[key] = Date.now(); else delete reviewed[key];
    const keys = Object.keys(reviewed);
    if (keys.length > 500) for (const k of keys.sort((a, b) => reviewed[a] - reviewed[b]).slice(0, 100)) delete reviewed[k];
    store.set('meta.reviewed', reviewed);
  }

  // ------------------------------------------------------------ the diff itself

  async function create() {
    if (editor) return;
    const m = await ctx.loadMonaco();
    editor = m.editor.createDiffEditor($('#diffView'), {
      readOnly: true, automaticLayout: true, minimap: { enabled: false }, theme: ctx.monacoTheme(), originalEditable: false,
      renderSideBySide: store.get('meta.sideBySide', false), useInlineViewWhenSpaceIsLimited: false, glyphMargin: true, renderOverviewRuler: false,
      fontFamily: MONO, fontSize: 13, scrollBeyondLastLine: false, hideUnchangedRegions: { enabled: true, contextLineCount: 4, minimumLineCount: 6 },
    });
    const ed = editor.getModifiedEditor();
    const T = m.editor.MouseTargetType;
    const onGutter = (t) => t === T.GUTTER_GLYPH_MARGIN || t === T.GUTTER_LINE_NUMBERS;
    ed.onMouseMove((e) => {
      const line = canComment() && e.target.position?.lineNumber;
      hover = ed.deltaDecorations(hover, line ? [{ range: new m.Range(line, 1, line, 1), options: { glyphMarginClassName: 'cm-add', glyphMarginHoverMessage: { value: 'Comment on this line' } } }] : []);
    });
    ed.onMouseLeave(() => { hover = ed.deltaDecorations(hover, []); });
    ed.onMouseDown((e) => { if (onGutter(e.target.type) && e.target.position) openBox(e.target.position.lineNumber); });
    ed.addAction({ id: 'tando.comment', label: 'Comment on this line', keybindings: [m.KeyCode.KeyC], run: () => openBox(ed.getPosition().lineNumber) });
    editor.onDidUpdateDiff(renderCount);
  }

  function renderCount() {
    const ch = editor.getLineChanges() || [];
    if (whole !== null) return stat(whole, 0);
    const n = (a, b) => (b >= a && b > 0 ? b - a + 1 : 0);
    const m = editor.getModel();
    const blank = (x) => x.getValueLength() === 0; // Monaco counts an empty file as one line
    // A deleted file's last line break is not a line of its own.
    const add = blank(m.modified) ? 0 : ch.reduce((t, c) => t + n(c.modifiedStartLineNumber, c.modifiedEndLineNumber), 0);
    const del = blank(m.original) ? 0 : ch.reduce((t, c) => t + n(c.originalStartLineNumber, c.originalEndLineNumber), 0) - (blank(m.modified) && m.original.getValue().endsWith('\n') ? 1 : 0);
    stat(add, del);
  }
  function stat(add, del) {
    $('#rvStat').replaceChildren(el('span', { className: 'add', textContent: `+${add}` }), ' ', el('span', { className: 'del', textContent: `−${del}` }));
  }

  /** list: [{ path, load: async () => ({ before, after, meta, onRevert?, session? }), key?, stamp? }] */
  async function open(list, index = 0) {
    items = list;
    at = index;
    await show();
  }
  async function show() {
    const it = items[at];
    if (!it) return;
    let d;
    try { d = await it.load(); } catch (e) { return toast(e.message); }
    if (items[at] !== it) return; // stepped on while loading
    closeBox();
    const m = await ctx.loadMonaco();
    ctx.openDiffPane(it.path, d.meta || '');
    await create();
    shown = { path: it.path, session: d.session || S.active };
    const old = editor.getModel();
    const lang = ctx.langFor(it.path);
    // Monaco sees an empty file as one line, and would show that as deleted. So a new file is compared
    // with itself, and its lines are marked as added here.
    const isNew = !d.before && !!d.after;
    whole = isNew ? d.after.replace(/\n$/, '').split('\n').length : null;
    editor.updateOptions({ hideUnchangedRegions: { enabled: !isNew, contextLineCount: 4, minimumLineCount: 6 }, renderSideBySide: !isNew && store.get('meta.sideBySide', false) });
    editor.setModel({ original: m.editor.createModel(isNew ? d.after : d.before, lang), modified: m.editor.createModel(d.after, lang) });
    if (isNew) editor.getModifiedEditor().createDecorationsCollection([{ range: new m.Range(1, 1, whole, 1), options: { isWholeLine: true, className: 'new-line' } }]);
    old?.original.dispose();
    old?.modified.dispose();
    marks = [];
    hover = [];
    $('#revertBtn').hidden = !d.onRevert;
    $('#revertBtn').onclick = async () => {
      if (!await ctx.sure({ title: `Undo this session's changes to ${base(it.path)}?`, body: `${it.path} goes back to how it was before.`, ok: 'Undo changes', danger: true })) return;
      try { await d.onRevert(); toast(`Reverted ${it.path}`); ctx.changed(); items.splice(at, 1); if (items.length) { at = Math.min(at, items.length - 1); show(); } else ctx.showReader(false); } catch (e) { toast(e.message); }
    };
    renderBar();
    $('#rvSplit').hidden = isNew;
    if (isNew) stat(whole, 0);
    renderComments();
  }
  function step(d) {
    if (items.length < 2) return;
    at = (at + d + items.length) % items.length;
    show();
  }

  function renderBar() {
    const it = items[at];
    $('#rvPos').textContent = items.length > 1 ? `${at + 1} of ${items.length}` : '';
    for (const id of ['#rvPrev', '#rvNext']) $(id).hidden = items.length < 2;
    $('#rvDone').hidden = !it.key;
    $('#rvDoneBox').checked = isReviewed(it.key, it.stamp);
    $('#rvSplit').classList.toggle('on', !!store.get('meta.sideBySide', false));
    $('#rvSplit').setAttribute('aria-pressed', String(!!store.get('meta.sideBySide', false)));
  }
  $('#rvPrev').onclick = () => step(-1);
  $('#rvNext').onclick = () => step(1);
  $('#rvDoneBox').onchange = (e) => {
    const it = items[at];
    setReviewed(it.key, e.target.checked);
    ctx.changed();
    if (e.target.checked && items.length > 1) step(1); // reviewed: on to the next one
  };
  $('#rvSplit').onclick = () => {
    const on = !store.get('meta.sideBySide', false);
    store.set('meta.sideBySide', on);
    editor?.updateOptions({ renderSideBySide: on });
    renderBar();
  };

  // ------------------------------------------------------------ line comments

  const canComment = () => shown && S.sessions.get(shown.session)?.info.kind === 'claude';
  function closeBox() {
    if (!zone) return;
    const id = zone.id;
    zone = null;
    editor.getModifiedEditor().changeViewZones((a) => a.removeZone(id));
  }
  function openBox(line) {
    if (!canComment()) return toast('Open a Claude session to comment on its code');
    closeBox();
    const ed = editor.getModifiedEditor();
    const { path, session } = shown;
    const old = comments.find((c) => c.path === path && c.line === line && c.session === session);
    const input = el('textarea', { rows: 2, value: old?.text || '', placeholder: 'What should change here?', ariaLabel: `Comment on line ${line}` });
    const save = el('button', { className: 'primary small', textContent: old ? 'Update' : 'Add comment' });
    const cancel = el('button', { className: 'ghost small', textContent: old ? 'Delete' : 'Cancel' });
    const finish = (text) => {
      comments = comments.filter((c) => c !== old);
      if (text) comments.push({ path, line, session, text, code: ed.getModel().getLineContent(line).trim().slice(0, 200) });
      closeBox();
      renderComments();
      ed.focus();
    };
    save.onclick = () => finish(input.value.trim());
    cancel.onclick = () => finish('');
    input.onkeydown = (e) => {
      e.stopPropagation();
      if (e.key === 'Escape') { closeBox(); ed.focus(); }
      if (e.key === 'Enter' && e.ctrlKey) finish(input.value.trim());
    };
    const node = el('div', { className: 'cm-box' }, input, el('div', { className: 'cm-acts' }, el('span', { className: 'muted', textContent: `Line ${line}` }), el('span', { className: 'spacer' }), cancel, save));
    for (const ev of ['mousedown', 'pointerdown', 'mousemove']) node.addEventListener(ev, (e) => e.stopPropagation());
    ed.changeViewZones((a) => { zone = { id: a.addZone({ afterLineNumber: line, heightInPx: 104, domNode: node }) }; });
    setTimeout(() => input.focus(), 30);
  }

  function renderComments() {
    if (editor && shown) {
      const m = window.monaco;
      marks = editor.getModifiedEditor().deltaDecorations(marks, comments.filter((c) => c.path === shown.path && c.session === shown.session)
        .map((c) => ({ range: new m.Range(c.line, 1, c.line, 1), options: { isWholeLine: true, className: 'cm-line', glyphMarginClassName: 'cm-dot', glyphMarginHoverMessage: { value: c.text } } })));
    }
    const mine = comments.filter((c) => c.session === shown?.session);
    $('#cmBar').hidden = !mine.length || $('#diffView').hidden;
    if (!mine.length) return;
    const files = new Set(mine.map((c) => c.path)).size;
    const name = S.sessions.get(shown.session)?.info.name || 'Claude';
    $('#cmCount').textContent = `${mine.length} comment${mine.length === 1 ? '' : 's'}${files > 1 ? ` in ${files} files` : ''}`;
    $('#cmSend').textContent = `Send to ${name}`;
  }
  $('#cmClear').onclick = () => {
    const gone = comments;
    comments = comments.filter((c) => c.session !== shown.session);
    renderComments();
    toast('Comments cleared', { label: 'Undo', run: () => { comments = gone; renderComments(); } });
  };
  $('#cmSend').onclick = async () => {
    const id = shown.session;
    const mine = comments.filter((c) => c.session === id).sort((a, b) => a.path.localeCompare(b.path) || a.line - b.line);
    const text = `I reviewed your changes. Please address these comments:\n\n${mine.map((c) => `${c.path}:${c.line}\n> ${c.code}\n${c.text}`).join('\n\n')}\n`;
    await ctx.goTo(id);
    S.sessions.get(id)?.term.paste(text); // left in the prompt, so you can add to it before Enter
    comments = comments.filter((c) => c.session !== id);
    renderComments();
    toast('Comments are in the prompt. Press Enter to send them.');
  };

  return {
    open, step, isReviewed,
    paneChanged(name) { const on = name === 'diff'; $('#reviewBar').hidden = !on; if (!on) $('#cmBar').hidden = true; },
    dropSession(id) { comments = comments.filter((c) => c.session !== id); },
  };
}
