// "A new version is out": asks GitHub for the latest release once a day. No account, no data sent,
// and it only shows a link; nothing is downloaded or installed by itself. Off in Settings.
'use strict';

const RELEASES = 'https://api.github.com/repos/NITHV/meta-cli/releases/latest';

/** Is version b newer than a? "0.10.0" is newer than "0.9.1". */
function isNewer(a, b) {
  const p = (v) => String(v).replace(/^v/, '').split('.').map((n) => parseInt(n, 10) || 0);
  const [x, y] = [p(a), p(b)];
  for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (y[i] || 0) > (x[i] || 0);
  return false;
}

function init(ctx) {
  let latest = null;
  async function check(force = false) {
    if (!force && (!ctx.app.isPackaged || !ctx.settings().updateCheck)) return null;
    try {
      const r = await fetch(RELEASES, { headers: { accept: 'application/vnd.github+json', 'user-agent': 'Tando' }, signal: AbortSignal.timeout(8000) });
      if (!r.ok) throw new Error(`GitHub answered ${r.status}`);
      const j = await r.json();
      latest = isNewer(ctx.app.getVersion(), j.tag_name) ? { version: String(j.tag_name).replace(/^v/, ''), url: String(j.html_url) } : null;
      ctx.send('update:available', latest);
    } catch (e) { if (force) throw new Error(`Couldn't check for updates: ${e.message}`); }
    return latest;
  }
  ctx.ipcMain.handle('update:check', () => check(true));
  setTimeout(check, 15_000).unref();
  setInterval(check, 24 * 3600_000).unref();
}

module.exports = { init, isNewer };
