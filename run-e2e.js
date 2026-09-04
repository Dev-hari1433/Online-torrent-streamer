#!/usr/bin/env node
/**
 * Root convenience runner for Torrent Streamer E2E Test Suite.
 * Forwards execution to server/tests/run-e2e.js
 */

const path = require('path');
const { spawn } = require('child_process');

const serverRunner = path.join(__dirname, 'server', 'tests', 'run-e2e.js');
const args = process.argv.slice(2);

const child = spawn(process.execPath, [serverRunner, ...args], {
  stdio: 'inherit',
  cwd: path.join(__dirname, 'server'),
});

child.on('exit', (code) => {
  process.exit(code || 0);
});
