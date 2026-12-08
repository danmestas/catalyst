#!/usr/bin/env node
// Run unit tests in parallel, then Wrangler e2e tests with bounded concurrency.
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';

const root = new URL('..', import.meta.url).pathname;
const list = dir => readdirSync(join(root, dir)).filter(f => f.endsWith('.test.mjs')).sort().map(f => join(dir, f));

function run(label, files, concurrency) {
  process.stdout.write(`\n=== ${label} (${files.length} files, concurrency=${concurrency}) ===\n`);
  const r = spawnSync(process.execPath, ['--test', `--test-concurrency=${concurrency}`, ...files], {
    cwd: root,
    stdio: 'inherit',
  });
  if (r.status !== 0) process.exit(r.status ?? 1);
}

const unitConcurrency = process.env.TEST_UNIT_CONCURRENCY || '4';
const e2eConcurrency = process.env.TEST_E2E_CONCURRENCY || '2';

run('unit tests', list('test/unit'), unitConcurrency);
run('e2e tests', list('test/e2e'), e2eConcurrency);
