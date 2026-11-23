'use strict';

const cp = require('child_process');
const electron = require('electron');

const env = { ...process.env };
// Ensure Electron runs as desktop runtime, not as Node CLI if inherited from parent IDE.
delete env.ELECTRON_RUN_AS_NODE;

const args = process.argv.slice(2);
if (args.length === 0) {
  args.push('.');
}

const child = cp.spawn(electron, args, {
  stdio: 'inherit',
  env,
  windowsHide: false,
});

child.on('close', (code) => {
  process.exit(code || 0);
});

child.on('error', (err) => {
  console.error('Failed to launch Electron:', err);
  process.exit(1);
});
