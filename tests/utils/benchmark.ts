import { log } from 'node:console';
import { readFileSync } from 'node:fs';
import process from 'node:process';

const THROUGHPUT = /^\d+(?:\.\d+)?$/;

const baseline = readThroughput(process.argv[2]);
const branch = readThroughput(process.argv[3]);
const change = ((branch - baseline) / baseline) * 100;

log(`Baseline: ${baseline} requests/sec, branch: ${branch} requests/sec`);
log(`Change: ${change.toFixed(2)}%`);

function readThroughput(file: string): number {
  const text = readFileSync(file, 'utf8').trim();
  const rate = Number(text);
  const hasValidFormat = THROUGHPUT.test(text);
  const isPositiveRate = Number.isFinite(rate) && rate > 0;
  const isValidRate = hasValidFormat && isPositiveRate;
  if (!isValidRate) {
    const message = `Expected a positive requests/sec measurement in ${file}`;
    throw new Error(message);
  }
  return rate;
}
