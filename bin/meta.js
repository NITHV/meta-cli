#!/usr/bin/env node
// Entry point. Node 24 runs the TypeScript sources directly (type stripping),
// so there is no build step. Tando runs this through Electron's own Node: drop that mark so the
// agents started from here don't inherit it. Silence the experimental warnings for node:sqlite.
delete process.env.ELECTRON_RUN_AS_NODE;
process.removeAllListeners('warning');
process.on('warning', (w) => {
  if (w.name !== 'ExperimentalWarning') console.warn(w.message);
});

await import('../src/cli.ts');
