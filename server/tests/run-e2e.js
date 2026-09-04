#!/usr/bin/env node
/**
 * Torrent Streamer E2E Test Suite Runner
 * Executes Tier 1 through Tier 4 tests with structured reporting and pass/fail semantics.
 * Usage:
 *   node tests/run-e2e.js
 *   node tests/run-e2e.js --tier=1
 *   node tests/run-e2e.js --tier=4
 *   node tests/run-e2e.js --filter="Acceptance Test"
 */

const path = require('path');
const { run } = require('node:test');
const { spec } = require('node:test/reporters');

// Parse CLI flags
const args = process.argv.slice(2);
const tierFlag = args.find((a) => a.startsWith('--tier='));
const filterFlag = args.find((a) => a.startsWith('--filter='));
const serverFlag = args.find((a) => a.startsWith('--server='));

const requestedTier = tierFlag ? tierFlag.split('=')[1] : null;
const requestedFilter = filterFlag ? filterFlag.split('=')[1] : null;
if (serverFlag) {
  process.env.TEST_SERVER_URL = serverFlag.split('=')[1];
}

const testsDir = __dirname;
const allFiles = [
  path.join(testsDir, 'tier1-feature-coverage.test.js'),
  path.join(testsDir, 'tier2-boundary-cases.test.js'),
  path.join(testsDir, 'tier3-cross-feature.test.js'),
  path.join(testsDir, 'tier4-real-world-scenarios.test.js'),
];

let targetFiles = allFiles;
if (requestedTier) {
  const tierIndex = parseInt(requestedTier, 10);
  if (tierIndex >= 1 && tierIndex <= 4) {
    targetFiles = [allFiles[tierIndex - 1]];
  } else {
    console.error(`Invalid tier: ${requestedTier}. Choose 1, 2, 3, or 4.`);
    process.exit(1);
  }
}

console.log('===============================================================');
console.log('   LUMORA TORRENT STREAMER — E2E TEST RUNNER');
console.log('===============================================================');
console.log(`Node runtime:     ${process.version}`);
console.log(`Test Directory:   ${testsDir}`);
console.log(`Target Tiers:     ${requestedTier ? `Tier ${requestedTier}` : 'All (Tiers 1 - 4)'}`);
if (requestedFilter) console.log(`Filter:           "${requestedFilter}"`);
if (process.env.TEST_SERVER_URL) console.log(`Target Server:    ${process.env.TEST_SERVER_URL}`);
console.log('Files:');
targetFiles.forEach((f) => console.log(`  - ${path.basename(f)}`));
console.log('---------------------------------------------------------------\n');

let passCount = 0;
let failCount = 0;
let skipCount = 0;
const failures = [];
const startTime = Date.now();

const testStream = run({
  files: targetFiles,
  concurrency: 1, // Sequential execution for deterministic scheduler testing
  only: false,
});

testStream.on('test:pass', (t) => {
  passCount++;
  // Filter out top-level describe suites from passing leaf count if nested
});

testStream.on('test:fail', (t) => {
  failCount++;
  failures.push({
    name: t.name,
    file: t.file ? path.basename(t.file) : 'unknown',
    error: t.details?.error || t.error || new Error('Test failed'),
  });
});

testStream.on('test:skip', () => {
  skipCount++;
});

// Format output through standard spec reporter
testStream.compose(spec).pipe(process.stdout);

testStream.on('end', () => {
  const durationMs = Date.now() - startTime;
  console.log('\n===============================================================');
  console.log('   E2E TEST RUN SUMMARY');
  console.log('===============================================================');
  console.log(`Total Duration:   ${(durationMs / 1000).toFixed(2)}s`);
  console.log(`Passed:           ${passCount}`);
  console.log(`Failed:           ${failCount}`);
  console.log(`Skipped:          ${skipCount}`);
  console.log('---------------------------------------------------------------');

  if (failCount > 0) {
    console.log('\n❌ FAILED TESTS DIAGNOSTICS:');
    failures.forEach((f, idx) => {
      console.log(`\n[${idx + 1}] ${f.file} -> ${f.name}`);
      console.log(`    Message: ${f.error.message}`);
      if (f.error.stack) {
        const stackLines = f.error.stack.split('\n').slice(1, 4).join('\n');
        console.log(`    Stack:\n${stackLines}`);
      }
    });
    console.log('\n===============================================================');
    console.log('STATUS: FAILED ❌');
    console.log('===============================================================');
    process.exit(1);
  } else {
    console.log('\n===============================================================');
    console.log('STATUS: ALL TESTS PASSED ✅');
    console.log('===============================================================');
    process.exit(0);
  }
});
