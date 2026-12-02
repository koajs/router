import { readFileSync } from 'node:fs';

function readThroughput(file) {
  const text = readFileSync(file, 'utf8').trim();
  const rate = Number(text);
  if (!/^\d+(?:\.\d+)?$/.test(text) || !Number.isFinite(rate) || rate <= 0) {
    throw new Error(`Expected a positive requests/sec measurement in ${file}`);
  }
  return rate;
}

const main = readThroughput(process.argv[2]);
const branch = readThroughput(process.argv[3]);
const threshold = Number(process.env.THRESHOLD);
if (
  !process.env.THRESHOLD?.trim() ||
  !Number.isFinite(threshold) ||
  threshold < 0
) {
  throw new Error('THRESHOLD must be a non-negative number');
}

const difference = main - branch;
console.log(`Main: ${main} requests/sec, branch: ${branch} requests/sec`);
console.log(
  `Difference: ${difference.toFixed(2)} requests/sec (threshold: ${threshold})`
);
if (difference > threshold) process.exitCode = 1;
