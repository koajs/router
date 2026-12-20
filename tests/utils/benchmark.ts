import assert from 'node:assert/strict';
import { log } from 'node:console';
import { readFileSync } from 'node:fs';
import process from 'node:process';

const DECIMAL = /^\d+(?:\.\d+)?$/;
const baseline = readSamples(process.argv[2]);
const branch = readSamples(process.argv[3]);
const change = ((branch.median - baseline.median) / baseline.median) * 100;
assert.ok(Number.isFinite(change), 'Invalid throughput change');
const percent = change.toFixed(2);
const limit = process.env.BENCHMARK_MAX_DROP_PERCENT;

log('### HTTP throughput (requests/sec)');
log('| Revision | Samples | Median |');
log('| --- | --- | ---: |');
log(`| Baseline | ${baseline.samples} | ${baseline.median} |`);
log(`| Branch | ${branch.samples} | ${branch.median} |`);
log(`\nChange: ${percent}%`);

if (limit) {
  const maxDrop = Number(limit);
  const validLimit = DECIMAL.test(limit) && maxDrop < 100;
  assert.ok(validLimit, 'BENCHMARK_MAX_DROP_PERCENT must be in [0, 100)');
  log(`\nMaximum allowed drop: ${maxDrop}%`);
  const regression = Number(percent) < -maxDrop;
  if (regression) process.exitCode = 1;
}

function readSamples(file: string) {
  const lines = readFileSync(file, 'utf8').trim().split(/\r?\n/);
  assert.equal(lines.length, 3, `Expected three measurements in ${file}`);
  const rates = lines.map((line) => {
    const rate = Number(line);
    const valid = DECIMAL.test(line) && Number.isFinite(rate) && rate > 0;
    assert.ok(valid, `Expected a positive requests/sec measurement in ${file}`);
    return rate;
  });
  const samples = rates.join(', ');
  const [, median] = rates.toSorted((a, b) => a - b);
  const result = { samples, median };
  return result;
}
