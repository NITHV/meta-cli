// What a session is asking for, and the answer. The active session shows its question in the
// footer (its terminal shows it too); a session in the background gets a card in the sidebar with
// the whole request, so you can answer without leaving what you're doing.

const SETTLE_MS = 400; // ignore a click or key that lands just as the request changes under it

export function init(ctx) {
  const { S, api, $, el, toast, tile, fmtAgo } = ctx;
  let signature = '';
  let changedAt = 0;

  const isNeeding = (s) => s.info.status === 'needs';
  const waiting = () => [...S.sessions.values()].filter((s) => isNeeding(s) && s.info.request).sort((a, b) => a.info.request.at - b.info.request.at);
  const active = () => S.sessions.get(S.active);
  /** The session the footer talks about: the one in front of you, else the one waiting longest. */
  const target = () => (active() && isNeeding(active()) ? active() : waiting()[0] || [...S.sessions.values()].find(isNeeding) || null);
  /** The whole request is visible in one line, so answering from afar hides nothing. */
  const fitsLine = (r) => r.kind === 'permission' && r.detail.trim() === r.subject && r.subject.length <= 100;

  /** Called on every render: remembers when the set of open requests last changed. */
  function track() {
    const sig = waiting().map((s) => s.info.request.id).join() + '|' + S.active;
    if (sig !== signature) { signature = sig; changedAt = performance.now(); }
  }

  async function answer(s, ans) {
    const r = s?.info.request;
    if (!r || performance.now() - changedAt < SETTLE_MS) return;
    try {
      if (!await api.answer(s.info.id, r.id, ans)) toast('That was already answered');
    } catch (e) { toast(e.message); }
    if (s === active()) s.term.focus();
  }
  /** Claude Code too old for request details: press the key its prompt expects. */
  function keys(s, k) { api.write(s.info.id, k); s.term.focus(); }
  const oldPrompt = (s) => !s.info.request && /permission|approve|allow/i.test(s.info.message || '');

  /** "Pushes to the remote": a nudge to read before saying yes. */
  const riskNode = (r) => (r?.risk ? el('span', { className: 'risk', innerHTML: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 4l9 16H3zM12 10v4M12 17v.5"/></svg>' }, r.risk) : null);

  // ------------------------------------------------------------ footer

  let footer = null; // { s, allow, always, deny }
  function renderFooter() {
    const s = target();
    const r = s?.info.request;
    const here = s && s === active();
    const who = $('#sbNeeds');
    const act = { allow: null, always: null, deny: null };
    if (!s) who.replaceChildren();
    else {
      const name = el('b', { textContent: s.info.name });
      const text = !r ? [` ${s.info.message ? s.info.message.replace(/^Claude\s+/i, '') : 'is waiting for you'}`]
        : r.kind === 'plan' ? [' has a plan ready']
          : r.kind === 'question' ? [' asks: ', el('span', { className: 'req-text', textContent: r.subject })]
            : [` wants to ${r.verb} `, el(r.code ? 'code' : 'span', { className: 'req-text', textContent: r.subject, title: r.detail.slice(0, 1500) })];
      who.replaceChildren(...[tile(s, true), el('span', { className: 'req-line' }, name, ...text), riskNode(r)].filter(Boolean));
      if (r?.kind === 'permission' && (here || fitsLine(r))) {
        act.allow = () => answer(s, { action: 'allow' });
        act.deny = () => answer(s, { action: 'deny' });
        if (r.always && here) act.always = () => answer(s, { action: 'always' });
      } else if (!r && here && oldPrompt(s)) {
        act.allow = () => keys(s, '1');
        act.always = () => keys(s, '2');
        act.deny = () => keys(s, '\x1b');
      }
    }
    const show = (id, fn, title) => { const b = $(id); b.hidden = !fn; b.onclick = fn; if (title) b.title = title; };
    show('#actAllow', act.allow, here ? 'Yes, this once' : `Allow this for ${s?.info.name}`);
    show('#actAlways', act.always, r?.always?.title || 'Yes, and don\'t ask again for this');
    show('#actDeny', act.deny, 'No. Claude stops and waits for you');
    $('#actAllow').classList.toggle('pri', !r?.risk);
    $('#actAlways .t').textContent = r?.always?.label || 'Always';
    const keyOf = (id, k) => { $(id).querySelector('kbd').textContent = k; };
    keyOf('#actAllow', here ? '1' : 'Ctrl Shift Y');
    keyOf('#actDeny', here ? 'Esc' : 'Ctrl Shift N');
    // Cut off by a narrow window? Then don't offer a one-click yes for something you can't read.
    if (!here && act.allow) {
      const t = who.querySelector('.req-text');
      if (t && t.scrollWidth > t.clientWidth + 1) { $('#actAllow').hidden = true; $('#actDeny').hidden = true; act.allow = act.deny = null; }
    }
    show('#actPlan', r?.kind === 'plan' ? () => readPlan(s) : null);
    const others = [...S.sessions.values()].some((x) => isNeeding(x) && x.info.id !== S.active);
    $('#actNext').hidden = !others;
    $('#actSep').hidden = !(act.allow || r?.kind === 'plan');
    footer = act;
  }
  /** Ctrl+Shift+Y / Ctrl+Shift+N */
  function shortcut(yes) {
    const fn = yes ? footer?.allow : footer?.deny;
    if (fn) return fn();
    const s = target();
    if (!s) return toast('Nothing is waiting for you');
    ctx.goTo(s.info.id); // too long to judge from a line: show it instead
  }

  // ------------------------------------------------------------ sidebar card

  function detailNode(r) {
    if (r.kind === 'question') return el('div', { className: 'req-q', textContent: r.subject });
    const box = el('pre', { className: 'req-detail', tabIndex: 0, ariaLabel: r.sides ? 'The start of the change' : 'The full request' });
    if (!r.sides) { box.textContent = r.detail; return box; }
    // Some of what goes and some of what comes, so neither side is out of sight. The rest is counted.
    const { gone, added } = changed(r.sides);
    const some = (list, max, cls, sign, word) => {
      const cut = list.length > max + 1 ? max : list.length;
      for (const l of list.slice(0, cut)) box.append(el('span', { className: cls, textContent: `${sign} ${l}\n` }));
      if (cut < list.length) box.append(el('span', { className: 'more', textContent: `   ${list.length - cut} more ${word}\n` }));
    };
    box.append(`${pathOf(r)}\n`);
    some(gone, 2, 'del', '-', 'removed');
    some(added, 3, 'add', '+', 'added');
    return box;
  }
  const pathOf = (r) => r.detail.split('\n', 1)[0];
  /** The lines that differ, without the unchanged ones Claude quotes around them. */
  function changed({ before, after }) {
    const split = (t) => (t ? t.replace(/\n$/, '').split('\n') : []);
    const a = split(before), b = split(after);
    while (a.length && b.length && a[0] === b[0]) { a.shift(); b.shift(); }
    while (a.length && b.length && a.at(-1) === b.at(-1)) { a.pop(); b.pop(); }
    return { gone: a, added: b };
  }
  /** The whole request in the reader: a real diff for an edit, the full text for anything else. */
  async function showAll(s) {
    const r = s.info.request;
    if (!r) return;
    if (!r.sides) return ctx.showDoc(r.label, s.info.name, '````\n' + r.detail + '\n````');
    const path = pathOf(r).replace(/\\/g, '/');
    let { before } = r.sides;
    // Writing over a file replaces it, so compare with what is there now.
    if (before === null) before = s.info.project === S.project && !s.info.isolated ? (await api.readFile(path).catch(() => null))?.content || '' : '';
    await ctx.openDiffs([{ path, load: async () => ({ before, after: r.sides.after, session: s.info.id, meta: `${s.info.name} asks to ${r.verb} this` }) }]);
  }
  function countNode(sides) {
    const { gone, added } = changed(sides);
    return el('span', { className: 'num', textContent: sides.before === null ? `${added.length} line${added.length === 1 ? '' : 's'}` : `−${gone.length} +${added.length}` });
  }
  function card(s) {
    const r = s.info.request;
    const acts = el('div', { className: 'req-acts' });
    const btn = (label, fn, cls = 'ghost small', title = '') => { const b = el('button', { className: cls, title }, label); b.onclick = fn; return b; };
    const open = btn('Open to answer', () => ctx.goTo(s.info.id), 'primary small');
    if (r.kind === 'plan') acts.append(btn('Read plan', () => readPlan(s), 'primary small'));
    else if (r.kind === 'question') {
      if (r.options) acts.classList.add('stack');
      acts.append(...(r.options || []).map((o) => btn(o.label, () => answer(s, { action: 'allow', option: o.label }), 'ghost small', o.description)), r.options ? '' : open);
    } else {
      acts.append(btn('Allow', () => answer(s, { action: 'allow' }), r.risk ? 'ghost small' : 'primary small'));
      if (r.always) acts.append(btn(r.always.label, () => answer(s, { action: 'always' }), 'ghost small', r.always.title));
      acts.append(btn('Deny', () => askWhy(s, acts), 'ghost small', 'Say no, with a reason if you like'));
      if (r.sides || r.detail.length > 400 || r.detail.split('\n').length > 8) acts.append(btn(r.sides ? 'See the change' : 'See all', () => showAll(s)));
    }
    return el('div', { className: 'req-card' },
      r.kind === 'question' ? null : el('div', { className: 'req-what' }, el('span', { textContent: r.kind === 'plan' ? 'Its plan is ready for your OK' : `Wants to ${r.verb}${r.fromSubagent ? ' (from a subagent)' : ''}` }), r.sides ? countNode(r.sides) : null),
      riskNode(r),
      r.kind === 'plan' ? null : detailNode(r), acts);
  }
  /** Deny, with room to say what to do instead. Claude reads the reason and carries on. */
  function askWhy(s, acts) {
    const input = el('input', { placeholder: 'What instead? (optional)', ariaLabel: 'Tell Claude what to do instead' });
    const go = el('button', { className: 'ghost small', textContent: 'Deny' });
    const send = () => { const message = input.value.trim(); input.blur(); answer(s, { action: 'deny', message }); };
    go.onmousedown = (e) => e.preventDefault(); // keep the field focused until the click counts
    go.onclick = send;
    input.onkeydown = (e) => {
      e.stopPropagation();
      if (e.key === 'Enter') send();
      if (e.key === 'Escape') input.blur();
    };
    acts.classList.remove('stack');
    acts.replaceChildren(input, go);
    input.focus();
  }

  async function readPlan(s) {
    const r = s.info.request;
    if (!r) return;
    const open = el('button', { className: 'primary', textContent: 'Answer in the terminal' });
    open.onclick = () => ctx.goTo(s.info.id);
    await ctx.showDoc('Plan', s.info.name, r.detail || '_Claude sent an empty plan._', [open]);
  }

  /** Second line of a sidebar row. */
  function rowText(s) {
    const st = s.info.status;
    if (st === 'needs') return s.info.request ? (s === active() ? s.info.request.label : '') : s.info.message || ''; // the card says it in full
    if (st === 'done') return s.info.message || '';
    return '';
  }
  function rowMeta(s) {
    const { status, request, since } = s.info;
    if (status === 'needs') return request?.kind === 'question' ? 'question' : request?.kind === 'plan' ? 'plan' : request || oldPrompt(s) ? 'permission' : 'waiting';
    return (status === 'working' || status === 'done') && since ? fmtAgo(since) : '';
  }
  const headText = (s) => ({ question: 'Asks you a question', plan: 'Plan ready', permission: 'Needs your permission' })[s.info.request?.kind] || (oldPrompt(s) ? 'Needs your permission' : 'Waiting for you');

  return { track, renderFooter, card, rowText, rowMeta, headText, shortcut, waiting };
}
