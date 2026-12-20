import { readFileSync } from 'node:fs';
import process from 'node:process';
import chalk from 'chalk';

const THROUGHPUT = /^\d+(?:\.\d+)?$/;
const DIFFERENCE_DECIMAL_PLACES = 2;
const INVALID_THRESHOLD_MESSAGE = 'THRESHOLD must be a non-negative number';
export const operations = 1_000_000;

// CI runs this file directly with the two wrk outputs.
const isDirectExecution = require.main === module;
if (isDirectExecution) compareBenchmarks();

/**
 * Get current high-resolution time in milliseconds
 * Uses process.hrtime.bigint() for better precision
 */
export function now(): number {
  return Number(process.hrtime.bigint()) / 1e6;
}

/**
 * Calculate operations per second
 */
export function getOpsSec(ms: number): number {
  return Math.round((operations * 1000) / ms);
}

/**
 * Print benchmark result
 */
export function print(name: string, time: number): number {
  const opsSec = getOpsSec(now() - time);
  console.log(
    chalk.yellow(name.padEnd(30)),
    opsSec.toLocaleString().padStart(12),
    'ops/sec'
  );
  return opsSec;
}

/**
 * Print section title
 */
export function title(name: string): void {
  console.log(
    chalk.green(`
${'='.repeat(name.length + 4)}
  ${name}
${'='.repeat(name.length + 4)}`)
  );
}

/**
 * Warmup function - runs the benchmark once to warm up JIT
 */
export function warmup(fn: () => void, iterations = 10_000): void {
  for (let i = 0; i < iterations; i++) {
    fn();
  }
}

export class Queue {
  private q: Array<(callback: () => void) => void> = [];
  private running = false;

  add(job: (callback: () => void) => void): void {
    this.q.push(job);
    if (!this.running) this.run();
  }

  private run(): void {
    this.running = true;
    const job = this.q.shift();
    if (job) {
      job(() => {
        if (this.q.length > 0) {
          this.run();
        } else {
          this.running = false;
        }
      });
    }
  }
}

function compareBenchmarks(): void {
  const main = readThroughput(process.argv[2]);
  const branch = readThroughput(process.argv[3]);
  const threshold = readThreshold();
  const difference = main - branch;
  const formattedDifference = difference.toFixed(DIFFERENCE_DECIMAL_PLACES);
  const ratesMessage = `Main: ${main} requests/sec, branch: ${branch} requests/sec`;
  const differenceMessage = `Difference: ${formattedDifference} requests/sec (threshold: ${threshold})`;
  console.log(ratesMessage);
  console.log(differenceMessage);
  const exceedsThreshold = difference > threshold;
  if (exceedsThreshold) process.exitCode = 1;
}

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

function readThreshold(): number {
  const value = process.env.THRESHOLD;
  const threshold = Number(value);
  const hasValue = Boolean(value?.trim());
  const isNonNegative = Number.isFinite(threshold) && threshold >= 0;
  const isValidThreshold = hasValue && isNonNegative;
  if (!isValidThreshold) throw new Error(INVALID_THRESHOLD_MESSAGE);
  return threshold;
}
