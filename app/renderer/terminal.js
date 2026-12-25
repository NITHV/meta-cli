// Everyday terminal comforts: find, clickable web links, and text size.

export function init(ctx) {
  const { S, api, $, el, svg } = ctx;
  let size = 13;
  let saveTimer;

  function setup(s) {
    s.search = new window.SearchAddon.SearchAddon({ highlightLimit: 1000 });
    s.term.loadAddon(s.search);
    s.search.onDidChangeResults(({ resultIndex, resultCount }) => { if (s === S.sessions.get(S.active)) showCount(resultIndex, resultCount); });
    s.term.loadAddon(new window.WebLinksAddon.WebLinksAddon((_e, url) => api.openExternal(url)));
    s.term.options.fontSize = size;
  }

  // ------------------------------------------------------------ find

  const bar = $('#findBar');
  const input = $('#findInput');
  const css = (n) => getComputedStyle(document.documentElement).getPropertyValue(n).trim();
  const opts = (more) => ({ ...more, decorations: { matchBackground: css('--accent-bg'), activeMatchBackground: css('--accent'), matchOverviewRuler: css('--accent'), activeMatchColorOverviewRuler: css('--accent') } });
  const active = () => S.sessions.get(S.active);
  function showCount(i, n) { $('#findCount').textContent = !input.value ? '' : n ? `${i + 1} of ${n}` : 'No matches'; }
  function openFind() {
    const s = active();
    if (!s) return;
    bar.hidden = false;
    const sel = s.term.getSelection();
    if (sel && !sel.includes('\n')) input.value = sel;
    input.focus();
    input.select();
    if (input.value) s.search.findPrevious(input.value, opts({ incremental: true }));
  }
  function closeFind(focus = true) {
    if (bar.hidden) return;
    bar.hidden = true;
    for (const s of S.sessions.values()) s.search?.clearDecorations();
    $('#findCount').textContent = '';
    if (focus) active()?.term.focus();
  }
  const find = (up) => { const s = active(); if (s && input.value) (up ? s.search.findPrevious(input.value, opts()) : s.search.findNext(input.value, opts())); };
  input.oninput = () => {
    if (!input.value) { active()?.search.clearDecorations(); return showCount(0, 0); }
    active()?.search.findPrevious(input.value, opts({ incremental: true })); // newest output first
  };
  input.onkeydown = (e) => {
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeFind(); }
    if (e.key === 'Enter') { e.preventDefault(); find(!e.shiftKey); }
  };
  $('#findUp').onclick = () => find(true);
  $('#findDown').onclick = () => find(false);
  $('#findClose').onclick = () => closeFind();

  // ------------------------------------------------------------ text size

  function setSize(px, save = true) {
    size = Math.min(28, Math.max(9, px || 13));
    for (const s of S.sessions.values()) {
      s.term.options.fontSize = size;
      try { if (!s.el.hidden) s.fit.fit(); } catch { /* not visible */ }
    }
    if (save) { clearTimeout(saveTimer); saveTimer = setTimeout(() => api.setSettings({ fontSize: size }), 500); }
  }
  /** Ctrl and + - 0 */
  function zoomKey(e) {
    if (!e.ctrlKey || e.altKey) return false;
    const d = e.key === '=' || e.key === '+' ? 1 : e.key === '-' ? -1 : e.key === '0' && !e.shiftKey ? 0 : null;
    if (d === null || (e.shiftKey && d !== 1)) return false; // Ctrl+Shift+- is Claude's undo
    setSize(d ? size + d : 13);
    return true;
  }
  $('#terminals').addEventListener('wheel', (e) => { if (!e.ctrlKey) return; e.preventDefault(); setSize(size + (e.deltaY < 0 ? 1 : -1)); }, { passive: false, capture: true });

  return { setup, openFind, closeFind, zoomKey, setSize, size: () => size };
}
