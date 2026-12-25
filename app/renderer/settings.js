// Settings, saved as you change them.

export function init(ctx) {
  const { api, $, el, toast } = ctx;
  let cur = {};

  async function set(patch) {
    try { cur = await api.setSettings(patch); ctx.applySettings(cur); } catch (e) { toast(e.message); }
  }
  let n = 0;
  const row = (label, hint, control) => {
    const id = `set-${n++}`;
    (control.matches('input,select') ? control : control.querySelector('input,select,button') || control).id = id;
    return el('div', { className: 'set-row' }, el('div', {}, el('label', { htmlFor: id, textContent: label }), hint ? el('p', { textContent: hint }) : null), control);
  };
  const toggle = (key) => {
    const i = el('input', { type: 'checkbox', className: 'switch', checked: !!cur[key], role: 'switch' });
    i.onchange = () => set({ [key]: i.checked });
    return i;
  };
  const choose = (key, opts, after) => {
    const s = el('select', { className: 'select' }, ...opts.map(([v, t]) => el('option', { value: String(v), textContent: t, selected: String(cur[key]) === String(v) })));
    s.onchange = async () => { const v = opts.find(([x]) => String(x) === s.value)[0]; await set({ [key]: v }); after?.(v); };
    return s;
  };
  const section = (title, ...rows) => el('section', {}, el('h3', { textContent: title }), ...rows);

  async function open() {
    cur = await api.settings();
    const { version } = await api.state();
    ctx.openPanel('settings', 'Settings', '');
    n = 0;
    const check = el('button', { className: 'ghost small', textContent: 'Check now' });
    check.onclick = async () => {
      check.disabled = true;
      try { const u = await api.checkUpdate(); if (!u) toast(`Tando ${version} is the latest version`); } catch (e) { toast(e.message); }
      check.disabled = false;
    };
    const link = (text, fn) => { const b = el('button', { className: 'ghost small', textContent: text }); b.onclick = fn; return b; };
    $('#settingsBody').replaceChildren(
      section('Appearance',
        row('Theme', '', choose('theme', [['dark', 'Dark'], ['light', 'Light'], ['contrast', 'High contrast']])),
        row('Terminal text size', 'Ctrl + and Ctrl - change it from anywhere.', choose('fontSize', [11, 12, 13, 14, 15, 16, 18, 20, 24].map((x) => [x, `${x} px`])))),
      section('Sessions',
        row('Name tabs automatically', 'Uses the title Claude gives each conversation, until you rename the tab.', toggle('autoName')),
        row('Track files changed by commands', 'Adds what shell commands change to Changes and the timeline, so you can undo that too.', toggle('trackShell')),
        row('Put idle sessions to sleep', 'Frees the memory they use. The conversation resumes when you open the tab. Sessions with Remote Control on are left running.', choose('sleepMinutes', [[10, 'After 10 minutes'], [30, 'After 30 minutes'], [60, 'After 1 hour'], [120, 'After 2 hours'], [0, 'Never']])),
        row('Permission rules', 'What Claude may do in this project without asking.', link('Edit rules', ctx.openPerms))),
      section('Alerts',
        row('Windows notifications', 'When a session you aren\'t looking at needs you or finishes.', toggle('notify')),
        row('Sounds', '', toggle('sound')),
        row('Run a command on events', 'Your own PowerShell when a session starts, finishes or needs you.', link('Edit commands', ctx.openHooks))),
      section('Phone',
        row('Keep Remote Control sessions running', 'Sessions you opened to your phone with /remote-control don\'t go to sleep, the PC stays awake while one is open, and one that crashes starts again. Closing the lid still puts the PC to sleep, unless you change that in Windows.', toggle('keepRemote')),
        row('Turn on phone access when Tando starts', 'Your phone\'s link stays the same, so a saved page keeps working.', toggle('phoneAuto')),
        row('Connect a phone', '', link('Show the code', ctx.openPhone))),
      section(`Tando ${version}`,
        row('Look for new versions once a day', 'Asks GitHub for the latest release. Nothing is installed by itself.', toggle('updateCheck')),
        row('Updates', '', check)));
  }

  return { open };
}
