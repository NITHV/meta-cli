// Final batch in the window: phone access + share links, live preview, watch mode,
// voice typing, daily recap, learning mode, and the task board.

export function init(ctx) {
  const { S, api, $, el, toast } = ctx;

  // ------------------------------------------------------------ a Markdown "document" panel

  async function showDoc(title, meta, md, actions = []) {
    ctx.openPanel('doc', title, meta);
    const html = await api.renderMd(md);
    const art = el('article', { className: 'markdown' });
    art.innerHTML = html; // rendered by markdown-it in the main process with raw HTML disabled
    $('#docBody').replaceChildren(el('div', { className: 'git-actions' }, el('span', { className: 'spacer' }), ...actions), art);
  }
  const busy = (label) => showDoc(label, '', `_${label}…_`);

  // ------------------------------------------------------------ phone access + share links

  async function openPhone() {
    ctx.openPanel('phone', 'Phone', '');
    renderPhone(await api.phone());
  }
  function qrSvg({ size, d }, label) {
    const ns = 'http://www.w3.org/2000/svg';
    const g = document.createElementNS(ns, 'svg');
    g.setAttribute('viewBox', `-3 -3 ${size + 6} ${size + 6}`); // the quiet zone scanners need
    g.setAttribute('role', 'img');
    g.setAttribute('aria-label', label);
    g.setAttribute('shape-rendering', 'crispEdges');
    const p = document.createElementNS(ns, 'path');
    p.setAttribute('d', d);
    g.append(p);
    return el('div', { className: 'qr' }, g);
  }
  function renderPhone(info, shareUrl = '') {
    const act = (label, fn, cls = 'ghost small') => {
      const b = el('button', { className: cls, textContent: label });
      b.onclick = async () => { try { await fn(); } catch (e) { toast(e.message); } };
      return b;
    };
    const linkRow = (url) => el('div', { className: 'grow-row' }, el('span', { className: 'gp mono', textContent: url }), act('Copy', () => { api.clipboardWrite(url); toast('Link copied'); }));
    if (!info.on) {
      return $('#phoneBody').replaceChildren(
        el('p', { className: 'lead', textContent: 'See every session from your phone, and answer the ones that need you.' }),
        el('p', { className: 'note', textContent: 'Works on the same Wi-Fi as this PC. Windows may ask to allow Tando through the firewall the first time.' }),
        el('div', { className: 'git-actions' }, act('Turn on phone access', async () => renderPhone(await api.setPhone(true)), 'primary')));
    }
    const s = S.sessions.get(S.active);
    $('#phoneBody').replaceChildren(...[
      info.urls.length ? qrSvg(info.qr[0], 'Code that opens Tando on your phone') : null,
      el('p', { className: 'lead', textContent: info.urls.length ? 'Scan this with your phone\'s camera.' : 'This PC has no Wi-Fi or LAN address right now.' }),
      el('p', { className: 'note', textContent: 'The code is a key: whoever has it can type into your sessions. The connection is not encrypted, so use it on a network you trust. It stays the same after a restart, so you can add the page to your home screen.' }),
      ...info.urls.map(linkRow),
      el('div', { className: 'git-actions' }, act('Make a new code', async () => {
        if (await ctx.sure({ title: 'Make a new code?', body: 'Phones that use the current one lose access until they scan again.', ok: 'Make a new code' })) renderPhone(await api.newPhoneLink());
      }), act('Turn off', async () => renderPhone(await api.setPhone(false)))),
      el('div', { className: 'ggroup-title', textContent: 'Let someone watch one session' }),
      el('p', { className: 'note', textContent: 'They see its terminal but can\'t type. Works while phone access is on.' }),
      el('div', { className: 'git-actions' },
        s ? act(`Make a link for ${s.info.name}`, async () => { const u = (await api.share(s.info.id))[0] || ''; api.clipboardWrite(u); toast('Watch-only link copied'); renderPhone(info, u); }) : el('span', { className: 'note', textContent: 'Open a session first.' }),
        act('Turn off all watch links', async () => { await api.revokeShares(); toast('Watch links no longer work'); renderPhone(info); })),
      shareUrl ? linkRow(shareUrl) : null].filter(Boolean));
  }

  // ------------------------------------------------------------ live preview

  let previewUrl = '';
  let reloadTimer;
  async function openPreview() {
    const ports = await api.ports().catch(() => []);
    const items = [
      ...ports.map((p) => ({ label: `http://localhost:${p.port}`, hint: `${p.name} · from ${p.session}`, run: () => showPreview(`http://localhost:${p.port}/`) })),
      { label: 'Serve this folder as a static site', hint: 'for plain HTML/CSS/JS projects', run: async () => showPreview(await api.previewStatic()) },
    ];
    if (items.length === 1) return items[0].run();
    ctx.F.openPicker({ placeholder: 'Preview which site?', items });
  }
  function showPreview(url) {
    previewUrl = url;
    ctx.openPanel('preview', 'Preview', url);
    $('#previewFrame').src = url;
  }
  $('#previewReload').onclick = () => { if (previewUrl) $('#previewFrame').src = previewUrl; };
  $('#previewOpen').onclick = () => previewUrl && api.openExternal(previewUrl);
  function filesChanged(touched) {
    if ($('#previewView').hidden || !previewUrl) return;
    if (!touched.some((f) => !/(^|\/)(node_modules|\.meta|\.git)\//.test(f))) return;
    clearTimeout(reloadTimer);
    reloadTimer = setTimeout(() => { $('#previewFrame').src = previewUrl; }, 600); // reload after Claude's edits settle
  }

  // ------------------------------------------------------------ watch mode

  let lastResult = null;
  async function toggleWatch() {
    const w = await api.watch();
    if (w.on) { await api.setWatch({ on: false }); renderTests(null); return toast('Watch mode off'); }
    const cmd = await ctx.C.ask({ title: 'Watch mode: run this command after every change', value: w.command, okLabel: 'Start' });
    if (!cmd?.trim()) return;
    try { const r = await api.setWatch({ on: true, command: cmd }); toast(`Watching: ${r.command}`); } catch (e) { toast(e.message); }
  }
  function renderTests(r, running = false) {
    const b = $('#sbTests');
    if (!r && !running) { b.hidden = true; return; }
    b.hidden = false;
    b.className = 'ci ' + (running ? 'running' : r.ok ? 'ok' : 'fail');
    b.textContent = running ? 'Tests running…' : r.ok ? `Tests passed in ${(r.ms / 1000).toFixed(1)}s` : 'Tests failed';
  }
  api.onWatchStatus(({ root }) => { if (root === S.project) renderTests(lastResult, true); });
  api.onWatchResult((r) => {
    if (r.root !== S.project) return;
    const wasOk = lastResult?.ok;
    lastResult = r;
    renderTests(r);
    if (!r.ok && wasOk !== false) toast('Tests failed. Click "Tests failed" in the footer to see why.');
  });
  $('#sbTests').onclick = () => {
    if (!lastResult) return;
    const fix = el('button', { className: 'primary', textContent: 'Fix with Claude' });
    fix.onclick = () => ctx.newSession('claude', { name: 'fix tests', prompt: `My tests fail. Command: ${lastResult.command}\n\nEnd of the output:\n\n${lastResult.output.slice(-5000)}\n\nFind the cause and fix it.` });
    showDoc('Test run', `${lastResult.command} · exit ${lastResult.code}`, '```\n' + lastResult.output.slice(-8000).replace(/```/g, "'''") + '\n```', lastResult.ok ? [] : [fix]);
  };

  // ------------------------------------------------------------ voice typing

  async function voice() {
    const s = S.sessions.get(S.active);
    if (!s) return toast('Pick a tab first');
    s.term.focus();
    await api.voice(); // Windows voice typing (Win+H) types into the focused terminal
    toast('Speak now. Windows voice typing writes into the terminal; press Enter to send.');
  }

  // ------------------------------------------------------------ daily recap + learning mode

  async function recap() {
    await busy('Building today’s recap');
    const md = await api.recap();
    const sum = el('button', { className: 'ghost small', textContent: 'Summarize with Claude (Haiku)' });
    sum.onclick = async () => {
      sum.disabled = true;
      sum.textContent = 'Summarizing…';
      try { const s = await api.summarizeRecap(md); await showDoc('Today', 'recap + summary', `${s}\n\n---\n\n${md}`); } catch (e) { toast(e.message); sum.disabled = false; sum.textContent = 'Summarize with Claude (Haiku)'; }
    };
    await showDoc('Today', 'from your Claude transcripts', md, [sum]);
  }

  async function explain() {
    const s = S.sessions.get(S.active);
    if (!s || s.info.kind !== 'claude') return toast('Pick a Claude tab first');
    await busy(`Explaining what happened in "${s.info.name}"`);
    try {
      const md = await api.explain(s.info.claudeId);
      await showDoc('What happened, and why', s.info.name, md);
    } catch (e) { toast(e.message); ctx.showReader(false); }
  }

  // ------------------------------------------------------------ task board

  let cards = [];
  const COLS = [['ideas', 'Ideas'], ['doing', 'Doing'], ['done', 'Done']];
  async function openBoard() {
    cards = await api.board();
    ctx.openPanel('board', 'Task board', S.project ? ctx.base(S.project) : '');
    renderBoard();
  }
  async function saveBoard() { cards = await api.setBoard(cards); renderBoard(); }
  function renderBoard() {
    if ($('#boardView').hidden) return;
    const col = ([key, label]) => {
      const list = cards.filter((c) => c.col === key).sort((a, b) => b.at - a.at);
      const box = el('div', { className: 'bcol' }, el('div', { className: 'ggroup-title', textContent: `${label} ${list.length || ''}` }));
      box.ondragover = (e) => { e.preventDefault(); box.classList.add('over'); };
      box.ondragleave = () => box.classList.remove('over');
      box.ondrop = (e) => {
        e.preventDefault();
        box.classList.remove('over');
        const c = cards.find((x) => x.id === e.dataTransfer.getData('text/card'));
        if (c && c.col !== key) { c.col = key; c.at = Date.now(); saveBoard(); }
      };
      for (const c of list) {
        const s = c.sessionId && S.sessions.get(c.sessionId);
        const card = el('div', { className: 'bcard', draggable: true },
          el('div', { className: 'btext', textContent: c.text }),
          s ? el('div', { className: 'bmeta' }, el('span', { className: 'dot ' + (s.info.status || 'paused') }), ` ${s.info.name}`) : null);
        card.ondragstart = (e) => e.dataTransfer.setData('text/card', c.id);
        const actions = el('div', { className: 'bactions' });
        if (key === 'ideas') {
          const go = el('button', { className: 'ghost small', textContent: 'Start Claude' });
          go.onclick = async () => {
            await ctx.newSession('claude', { name: c.text.slice(0, 24), prompt: c.text });
            c.sessionId = S.active;
            c.col = 'doing';
            c.at = Date.now();
            saveBoard();
          };
          actions.append(go);
        }
        if (s) { const open = el('button', { className: 'ghost small', textContent: 'Open tab' }); open.onclick = () => ctx.activate(s.info.id); actions.append(open); }
        const del = el('button', { className: 'gbtn', textContent: 'Delete' });
        del.onclick = () => { cards = cards.filter((x) => x !== c); saveBoard(); };
        actions.append(del);
        card.append(actions);
        box.append(card);
      }
      if (!list.length) box.append(el('p', { className: 'note', textContent: { ideas: 'What you add above waits here until you start Claude on it.', doing: 'Cards you start Claude on move here.', done: 'Drag a card here when its work is finished.' }[key] }));
      return box;
    };
    $('#boardCols').replaceChildren(...COLS.map(col));
  }
  $('#boardAdd').onsubmit = async (e) => {
    e.preventDefault();
    const text = $('#boardText').value.trim();
    if (!text) return;
    cards.push({ text, col: 'ideas', at: Date.now() });
    $('#boardText').value = '';
    await saveBoard();
  };
  $('#boardText').onkeydown = (e) => e.stopPropagation();

  // ------------------------------------------------------------ hooks

  return {
    showDoc,
    openPhone,
    filesChanged,
    projectEntered() { lastResult = null; renderTests(null); api.watch().then((w) => { if (w.on) renderTests(null, true); }); },
    statusChanged() { if (!$('#boardView').hidden) renderBoard(); },
    voice,
    commands: () => [
      { label: 'Phone access (watch and answer from your phone)…', run: openPhone },
      { label: 'Share this tab as a read-only link…', run: openPhone },
      { label: 'Live preview of this web project…', run: openPreview },
      { label: 'Watch mode: run tests on every change (toggle)', run: toggleWatch },
      { label: 'Voice typing into the terminal', key: 'Ctrl Shift Space', run: voice },
      { label: "Today's recap", run: recap },
      { label: 'Explain what Claude did in this tab (learning mode)', run: explain },
      { label: 'Task board', run: openBoard },
    ],
  };
}
