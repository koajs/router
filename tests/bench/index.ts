import Ajv from 'ajv';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { json } from 'node:stream/consumers';
import { isDeepStrictEqual } from 'node:util';
import {
  http,
  cpuMetrics,
  project,
  registration,
  settings,
  loadTimeout,
  type HttpSettings
} from '../utils/http';
import { measure as match } from './match/index.ts';
import { dispatch } from './dispatch/index.ts';
import { baselineError, memoryLabel, metrics, notes } from './constants';
import profiles from './index.json';
import matchInputs from './match/index.json';
import dispatchInputs from './dispatch/index.json';
import schema from './index.schema.json';
import type { MatchParameters } from './match/index.ts';
import type { DispatchParameters } from './dispatch/index.ts';

export type Workload =
  | { name: 'match'; parameters: MatchParameters }
  | { name: 'dispatch'; parameters: DispatchParameters };

type Metrics = Record<string, number>;
type Tolerance = Record<string, number | null>;
type Verdict = 'pass' | 'fail' | 'inconclusive' | 'retry' | 'info';
type Pair = { base: Metrics; head: Metrics; changes: Metrics };
type Attempt = Pair & { orders: Pair[] };
type Comparison = {
  attempts: Attempt[];
  votes: Record<string, boolean[]>;
  verdict: Record<string, Verdict>;
};
type Roots = { base: string; head: string };
type Measurement = {
  metrics: Metrics;
  resources?: ReturnType<typeof cpuMetrics>;
  peakRssMiB?: number;
};
type Entry = Comparison & {
  workload: Workload;
  tolerance: Tolerance;
  peakRssMiB?: Metrics;
};
type VerdictEntry = { workload: Workload; verdict: Record<string, Verdict> };
type Counts = Record<
  string,
  { pass: number; fail: number; inconclusive: number }
>;
type SampleContext = {
  phase: string;
  round: number;
  side?: string;
  peaks?: Metrics;
};

const validate = new Ajv().compile(schema);
const configuration = {
  http: profiles,
  match: matchInputs,
  dispatch: dispatchInputs
};
const components = ['match', 'dispatch'];
const format = new Intl.NumberFormat('en-US', { maximumSignificantDigits: 4 });

function main(args: string[]) {
  const [basePath, headPath = '.', component, index] = args;
  assert.ok(basePath, baselineError);
  assert.ok(
    args.length <= 4 && !args.some((value) => value.startsWith('--')),
    'Unknown benchmark arguments'
  );
  const selected = selectWorkloads(component, index);
  const base = path.resolve(basePath);
  const head = path.resolve(headPath);
  const roots = { base, head };
  const output = path.resolve(process.env.BENCH_OUTPUT || 'coverage/bench');
  fs.mkdirSync(output, { recursive: true });
  const directory = fs.mkdtempSync(path.join(output, 'run-'));
  runComparisons(roots, selected, directory, !component);
}

export function selectWorkloads(
  component?: string,
  index?: string
): Workload[] {
  const selected = workloads().filter(
    (workload) => !component || workload.name === component
  );
  assert.ok(selected.length, `Unknown component: ${component}`);
  if (index === undefined) return selected;
  assert.ok(component, 'A workload index requires a component');
  const validIndex = /^(0|[1-9]\d*)$/.test(index);
  assert.ok(validIndex, `Invalid workload index: ${index}`);
  const position = Number(index);
  const workload = selected[position];
  assert.ok(workload, `Unknown workload index: ${component} ${index}`);
  const result = [workload];
  return result;
}

export function compare(
  roots: Roots,
  workload: Workload,
  directory: string
): Entry {
  const log = path.join(directory, 'samples.jsonl');
  const peaks: Metrics = {};
  const keys = metricNames(workload.name);
  const { base } = roots;
  const control = { base, head: base };
  const tolerance = calibrate(keys, (round) => {
    const context = { phase: 'control', round };
    const { changes } = pair(control, workload, log, context);
    return changes;
  });
  const comparison = compareAttempts(tolerance, (round) => {
    const context = { phase: 'comparison', round, peaks };
    const result = pair(roots, workload, log, context);
    return result;
  });
  const result: Entry = { workload, tolerance, ...comparison };
  if (peaks.head !== undefined) result.peakRssMiB = peaks;
  return result;
}

export function validateMetrics(
  name: string,
  values: Metrics,
  { allowZeroCpu = false } = {}
) {
  const keys = metricNames(name);
  assert.deepEqual(Object.keys(values).sort(), keys, `${name} sample metrics`);
  keys.forEach((key) => {
    const value = values[key];
    const zeroCpu = allowZeroCpu && key === 'cpuUsPerRequest' && value === 0;
    const valid = Number.isFinite(value) && (value > 0 || zeroCpu);
    assert.ok(valid, `${name}: invalid ${key}`);
  });
}

export function validateResources(name: string, sample: Measurement) {
  if (name === 'match') return;
  assert.ok(sample.resources, `${name}: invalid resources`);
  const { requests, userUs, systemUs, cpuUsPerRequest } = sample.resources;
  const expected = cpuMetrics({ user: userUs, system: systemUs }, requests);
  assert.equal(cpuUsPerRequest, expected.cpuUsPerRequest);
  assert.equal(sample.metrics.cpuUsPerRequest, expected.cpuUsPerRequest);
  const validPeak =
    Number.isFinite(sample.peakRssMiB) && sample.peakRssMiB! > 0;
  assert.ok(validPeak, `${name}: invalid peakRssMiB`);
}

export function compareAttempts(
  tolerance: Tolerance,
  samplePair: (round: number) => Pair
): Comparison {
  const keys = Object.keys(tolerance);
  const votes: Record<string, boolean[]> = Object.fromEntries(
    keys.map((key) => [key, []])
  );
  const verdict: Record<string, Verdict> = Object.fromEntries(
    keys.map((key) => {
      const status = tolerance[key] === null ? 'inconclusive' : 'retry';
      const verdict = key === 'p99Ms' ? 'info' : status;
      const entry = [key, verdict];
      return entry;
    })
  );
  const attempts: Attempt[] = [];
  for (let round = 1; round <= 3; round++) {
    const first = samplePair(round * 2 - 1);
    const second = samplePair(round * 2);
    const attempt = balancedAttempt(first, second);
    attempts[round - 1] = attempt;
    if (!recordVotes(tolerance, attempt, votes, verdict)) break;
  }
  const comparison = { attempts, votes, verdict };
  return comparison;
}

export function calibrate(
  keys: string[],
  sampleControl: (round: number) => Metrics
): Tolerance {
  const controls = Object.fromEntries(
    keys.map((key) => [key, { quiet: 0, maximum: 0 }])
  );
  for (let round = 1; round <= 6; round++) {
    recordControl(keys, controls, sampleControl(round));
  }
  const limits = keys.map((key) => {
    const { quiet, maximum } = controls[key];
    const limit = quiet === 6 ? maximum : null;
    const entry = [key, limit];
    return entry;
  });
  const tolerance = Object.fromEntries(limits);
  return tolerance;
}

export function profilesFor(
  roots: Roots,
  workload: Workload,
  directory: string,
  index: number
) {
  (['base', 'head'] as const).forEach((side) => {
    const filename = `${workload.name}-${index}-${side}.cpuprofile`;
    try {
      runSample(roots[side], workload, [
        '--cpu-prof',
        '--cpu-prof-dir',
        directory,
        '--cpu-prof-name',
        filename
      ]);
    } catch (error) {
      fs.rmSync(path.join(directory, filename), { force: true });
      const message = String(error);
      const record = { workload, side, error: message };
      const log = path.join(directory, 'profile-errors.jsonl');
      fs.appendFileSync(log, JSON.stringify(record) + '\n');
      console.error('CPU profiling failed:', message);
    }
  });
}

export function runSample(
  root: string,
  workload: Workload,
  flags: string[] = []
): Measurement {
  const args = flags.concat(
    '--require',
    registration,
    __filename,
    '--sample',
    root
  );
  const input = JSON.stringify({ workload, settings });
  const env = { ...process.env, TS_NODE_PROJECT: project };
  const maxBuffer = 16 * 1024 * 1024;
  const timeout = sampleTimeout(workload.name);
  const output = execFileSync(process.execPath, args, {
    input,
    env,
    encoding: 'utf8',
    timeout,
    maxBuffer
  });
  const measurement = JSON.parse(output);
  return measurement;
}

export function sampleTimeout(
  name: Workload['name'],
  profile: HttpSettings = settings
) {
  if (name === 'match') return 180_000;
  const timeout = loadTimeout(profile) + 60_000;
  return timeout;
}

export function render(
  report: Entry[],
  conclusion: string,
  plannedWorkloads: number
) {
  const heading = [
    '### Router benchmarks',
    '',
    `Benchmarks **${conclusion}**. ${report.length} of ${plannedWorkloads} workloads completed.`
  ];
  const results = evidence(metricCounts(report)).map(
    ({ message }) => '- ' + message
  );
  const headings = [
    'Component',
    'Metric',
    'Base',
    'Head',
    'Δ vs base (base first / head first)',
    'Slowdown limit',
    'Attempts',
    'Result'
  ];
  const table = [tableRow(headings), tableRow(headings.map(() => '---'))];
  const rows = report.flatMap(reportRows);
  const summary =
    heading.concat('', results, '', notes, '', table, rows).join('\n') + '\n';
  return summary;
}

export function checkReports(directory: string) {
  const directories = fs
    .readdirSync(directory)
    .filter((name) => name.startsWith('run-'));
  const runs = directories.map((name) => readRun(path.join(directory, name)));
  const report = runs.flatMap((run) => run.report);
  const results = checkReport(report);
  const environments = runs.map((run) => run.environment);
  validateEnvironments(environments);
  results.forEach(({ message }) => console.log(message));
}

export function checkReport(
  report: VerdictEntry[],
  expected = workloads(),
  requireConclusive = true
) {
  assert.deepEqual(
    workloadKeys(report.map((entry) => entry.workload)),
    workloadKeys(expected),
    'Missing or duplicate benchmark workloads'
  );
  report.forEach((entry) => {
    const names = metricNames(entry.workload.name);
    assert.deepEqual(
      Object.keys(entry.verdict).sort(),
      names,
      'Missing benchmark verdicts'
    );
  });
  const results = evidence(metricCounts(report), requireConclusive);
  results.forEach(({ message, failed }) => {
    assert.ok(!failed, message);
  });
  return results;
}

export function metricNames(name: string) {
  assert.ok(components.includes(name), `Unknown component: ${name}`);
  const matching = ['matchUs'];
  if (name === 'match') return matching;
  const http = ['cpuUsPerRequest', 'p99Ms', 'requestsPerSec'];
  return http;
}

export function evidence(counts: Counts, requireConclusive = true) {
  const enforced = Object.entries(counts).filter(([key]) => key !== 'p99Ms');
  const results = enforced.map(([key, totals]) => {
    const { pass, fail, inconclusive } = totals;
    const conclusive = pass + fail;
    const total = conclusive + inconclusive;
    const complete = conclusive > 0 && inconclusive === 0;
    const label = complete
      ? metrics[key]
      : `Insufficient evidence for ${metrics[key]}`;
    const message = `${label} — ${conclusive}/${total} conclusive (${pass} passed, ${fail} failed, ${inconclusive} inconclusive)`;
    const missingEvidence = requireConclusive && !complete;
    const failed = fail > 0 || missingEvidence;
    const result = { message, failed };
    return result;
  });
  return results;
}

export function workloads(config: unknown = configuration): Workload[] {
  if (!validate(config)) {
    const details = JSON.stringify(validate.errors);
    throw new Error(`Invalid benchmark configuration: ${details}`);
  }
  const { match, dispatch } = config as {
    match: MatchParameters[];
    dispatch: DispatchParameters[];
  };
  const matching: Workload[] = match.map((parameters) => ({
    name: 'match',
    parameters
  }));
  const requests: Workload[] = dispatch.map((parameters) => ({
    name: 'dispatch',
    parameters
  }));
  const selected = matching.concat(requests);
  return selected;
}

async function run() {
  const args = process.argv.slice(2);
  const [mode, root, specification] = args;
  workloads();
  if (mode === '--check') {
    assert.ok(root && args.length === 2, 'Usage: --check <report directory>');
    checkReports(root);
    return;
  }
  if (mode === '--smoke') {
    assert.ok(args.length <= 2, 'Usage: --smoke [component]');
    await smoke(root);
    return;
  }
  if (mode === '--sample') {
    assert.ok(args.length <= 3, 'Usage: --sample <root> [workload JSON]');
    await sampleMode(root, specification);
    return;
  }
  main(args);
}

function reportRows(entry: Entry) {
  const measured = Object.entries(entry.verdict).map(([key, verdict]) =>
    metricRow(entry, key, verdict)
  );
  if (!entry.peakRssMiB) return measured;
  const { base, head } = entry.peakRssMiB;
  const memory = tableRow([
    label(entry.workload),
    memoryLabel,
    format.format(base),
    format.format(head),
    difference(base, head),
    '—',
    '—',
    'info'
  ]);
  const rows = measured.concat(memory);
  return rows;
}

function metricRow(entry: Entry, key: string, verdict: Verdict) {
  const informational = verdict === 'info';
  const measuredRounds = entry.votes[key].length || 1;
  const rounds = informational ? entry.attempts.length : measuredRounds;
  const { base, head, orders } = entry.attempts[rounds - 1];
  const delta = orders
    .map((pair) => difference(pair.base[key], pair.head[key]))
    .join(' / ');
  const direction = key === 'requestsPerSec' ? -1 : 1;
  const tolerance = entry.tolerance[key];
  const calibratedLimit =
    tolerance === null
      ? 'unstable control'
      : format.format(100 * Math.expm1(direction * tolerance)) + '%';
  const limit = informational ? '—' : calibratedLimit;
  const values = [
    label(entry.workload),
    metrics[key],
    format.format(base[key]),
    format.format(head[key]),
    delta,
    limit,
    rounds,
    verdict
  ];
  const row = tableRow(values);
  return row;
}

async function sampleMode(root: string, specification?: string) {
  assert.ok(root, 'Provide a router checkout for --sample');
  const input =
    specification === undefined
      ? await json(process.stdin)
      : JSON.parse(specification);
  const workload: Workload = input.workload ?? input;
  const profile: HttpSettings = input.settings ?? settings;
  assert.deepEqual(
    profile,
    settings,
    'HTTP profile differs from selected configuration'
  );
  const valid = workloads().some((selected) =>
    isDeepStrictEqual(selected, workload)
  );
  assert.ok(valid, 'Unknown benchmark workload');
  const result = await sample(path.resolve(root), workload, undefined, profile);
  validateMetrics(workload.name, result.metrics);
  validateResources(workload.name, result);
  process.stdout.write(JSON.stringify(result));
}

async function smoke(component?: string) {
  const selected = workloads().filter(
    (workload) => !component || workload.name === component
  );
  assert.ok(selected.length, `Unknown component: ${component}`);
  for (const workload of selected) {
    const result = await sample(path.resolve(__dirname, '../..'), workload, 1);
    validateMetrics(workload.name, result.metrics, { allowZeroCpu: true });
    validateResources(workload.name, result);
    console.log(label(workload), 'ok');
  }
}

async function sample(
  root: string,
  workload: Workload,
  maximum?: number,
  profile = settings
): Promise<Measurement> {
  if (workload.name === 'match') {
    const result = await match(root, workload.parameters);
    return result;
  }
  const options = { maximum, profile };
  const result = await http(root, dispatch, workload.parameters, options);
  return result;
}

function runComparisons(
  roots: Roots,
  selected: Workload[],
  directory: string,
  complete: boolean
) {
  const reportPath = path.join(directory, 'report.json');
  if (process.env.GITHUB_OUTPUT)
    fs.appendFileSync(process.env.GITHUB_OUTPUT, `report=${reportPath}\n`);
  fs.writeFileSync(
    path.join(directory, 'environment.json'),
    JSON.stringify(metadata(roots, selected), null, 2)
  );
  fs.writeFileSync(reportPath, '[]');
  console.log(directory);
  const report: Entry[] = [];
  let conclusion = 'incomplete';
  try {
    selected.forEach((workload, index) => {
      const result = compare(roots, workload, directory);
      report[index] = result;
      fs.writeFileSync(reportPath, JSON.stringify(report, null, 2));
      console.log(label(workload), result.verdict);
      const failed = Object.values(result.verdict).includes('fail');
      const collectProfiles = failed || process.env.BENCH_PROFILES === 'true';
      if (collectProfiles) profilesFor(roots, workload, directory, index);
    });
    checkReport(report, selected, complete);
    conclusion = complete
      ? 'passed'
      : 'selected workloads completed; suite evidence pending';
  } catch (error) {
    conclusion = 'failed or incomplete';
    throw error;
  } finally {
    writeSummary(directory, report, conclusion, selected.length);
  }
}

function label({ name, parameters }: Workload) {
  const parts = [name, parameters.kind, `${parameters.routeCount} routes`];
  if ('middlewareDepth' in parameters) {
    const label = parts
      .concat(`depth ${parameters.middlewareDepth}`)
      .join(' · ');
    return label;
  }
  const label = parts.join(' · ');
  return label;
}

function pair(
  roots: Roots,
  workload: Workload,
  log: string,
  { phase, round, peaks }: SampleContext
): Pair {
  const order: ('base' | 'head')[] =
    round % 2 ? ['base', 'head'] : ['head', 'base'];
  const values: Record<string, Metrics> = {};
  order.forEach((side) => {
    const context = { phase, round, side, peaks };
    values[side] = measure(roots[side], workload, log, context);
  });
  const changes = Object.fromEntries(
    Object.entries(values.base).map(([key, base]) => {
      const head = values.head[key];
      const ratio = key === 'requestsPerSec' ? base / head : head / base;
      const slowdown = Math.log(ratio);
      const entry = [key, slowdown];
      return entry;
    })
  );
  const { base, head } = values;
  const pair = { base, head, changes };
  return pair;
}

function measure(
  root: string,
  workload: Workload,
  log: string,
  { phase, round, side = 'base', peaks }: SampleContext
) {
  const result = runSample(root, workload);
  const entry = { phase, round, side, root, workload, result };
  fs.appendFileSync(log, JSON.stringify(entry) + '\n');
  validateMetrics(workload.name, result.metrics);
  validateResources(workload.name, result);
  const hasPeak = peaks && result.peakRssMiB !== undefined;
  if (hasPeak) peaks[side] = Math.max(peaks[side] ?? 0, result.peakRssMiB!);
  const { metrics } = result;
  return metrics;
}

function recordVotes(
  tolerance: Tolerance,
  attempt: Attempt,
  votes: Comparison['votes'],
  verdict: Comparison['verdict']
) {
  Object.keys(tolerance).forEach((key) => {
    if (verdict[key] !== 'retry') return;
    const slower = attempt.changes[key] > tolerance[key]!;
    votes[key] = votes[key].concat(slower);
    verdict[key] = decision(votes[key]);
  });
  const retry = Object.values(verdict).includes('retry');
  return retry;
}

function decision(votes: boolean[]): Verdict {
  if (!votes[0]) return 'pass';
  if (votes.filter(Boolean).length >= 2) return 'fail';
  if (votes.length === 3) return 'pass';
  return 'retry';
}

function balancedAttempt(first: Pair, second: Pair): Attempt {
  const base: Metrics = {};
  const head: Metrics = {};
  const changes: Metrics = {};
  Object.keys(first.changes).forEach((key) => {
    base[key] = (first.base[key] + second.base[key]) / 2;
    head[key] = (first.head[key] + second.head[key]) / 2;
    changes[key] = Math.min(first.changes[key], second.changes[key]);
  });
  const orders = [first, second];
  const attempt = { base, head, changes, orders };
  return attempt;
}

function recordControl(
  keys: string[],
  controls: Record<string, { quiet: number; maximum: number }>,
  changes: Metrics
) {
  keys.forEach((key) => {
    const difference = Math.abs(changes[key]);
    const limit = Math.log(key === 'p99Ms' ? 1.2 : 1.1);
    const control = controls[key];
    control.maximum = Math.max(control.maximum, difference);
    if (difference <= limit) control.quiet++;
  });
}

function difference(base: number, head: number) {
  const change = 100 * (head / base - 1);
  const sign = change > 0 ? '+' : '';
  const difference = `${sign}${format.format(change)}%`;
  return difference;
}

function metadata(roots: Roots, selected: Workload[]) {
  const base = revisionSha(roots.base);
  const head = revisionSha(roots.head);
  const baseBuild = artifactFingerprint(roots.base);
  const headBuild = artifactFingerprint(roots.head);
  const artifacts = { base: baseBuild, head: headBuild };
  const { version: tinybench } = require('../../package-lock.json').packages[
    'node_modules/tinybench'
  ];
  const release = os.release();
  const arch = os.arch();
  const cpu = os.cpus()[0]?.model;
  const cores = os.availableParallelism();
  const system = { os: release, arch, cpu, cores };
  const { length: plannedWorkloads } = selected;
  const allWorkloads = workloads();
  const inCI =
    process.env.GITHUB_ACTIONS === 'true' ||
    process.env.GITHUB_EVENT_NAME === 'pull_request';
  const profile = inCI ? 'pullRequest' : 'full';
  const { version: node } = process;
  const { ImageVersion: runnerImage } = process.env;
  const environment = {
    base,
    head,
    artifacts,
    node,
    tinybench,
    ...system,
    runnerImage,
    profile,
    http: settings,
    workloads: allWorkloads,
    selectedWorkloads: selected,
    plannedWorkloads
  };
  return environment;
}

function revisionSha(cwd: string) {
  const output = execFileSync('git', ['rev-parse', 'HEAD'], {
    cwd,
    encoding: 'utf8'
  });
  const sha = output.trim();
  return sha;
}

function artifactFingerprint(root: string) {
  const filename = path.join(root, 'dist/index.js');
  const content = fs.readFileSync(filename);
  const dependencies = productionDependencies(root);
  const fingerprint = createHash('sha256')
    .update(content)
    .update('\0')
    .update(dependencies)
    .digest('hex');
  return fingerprint;
}

function productionDependencies(cwd: string) {
  const shell = process.platform === 'win32';
  const output = execFileSync('npm', ['ls', '--omit=dev', '--all', '--json'], {
    cwd,
    shell,
    encoding: 'utf8'
  });
  return output;
}

function writeSummary(
  directory: string,
  report: Entry[],
  conclusion: string,
  planned: number
) {
  const summary = render(report, conclusion, planned);
  fs.writeFileSync(path.join(directory, 'summary.md'), summary);
  if (process.env.GITHUB_STEP_SUMMARY)
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
}

function validateEnvironments(environments: Record<string, unknown>[]) {
  const keys = [
    'base',
    'head',
    'artifacts',
    'node',
    'tinybench',
    'profile',
    'http',
    'workloads'
  ];
  const common = (environment: Record<string, unknown>) =>
    keys.map((key) => {
      assert.ok(
        Object.hasOwn(environment, key),
        `Missing benchmark environment: ${key}`
      );
      const value = environment[key];
      return value;
    });
  const reference = common(environments[0]);
  environments.forEach((environment) => {
    assert.deepEqual(
      common(environment),
      reference,
      'Mismatched benchmark environments'
    );
  });
}

function readRun(directory: string) {
  const reportFile = path.join(directory, 'report.json');
  const environmentFile = path.join(directory, 'environment.json');
  const report = JSON.parse(fs.readFileSync(reportFile, 'utf8')) as Entry[];
  const environment = JSON.parse(
    fs.readFileSync(environmentFile, 'utf8')
  ) as Record<string, unknown>;
  assert.ok(Array.isArray(report), 'Invalid benchmark report');
  validateRunEnvironment(environment, report);
  const run = { report, environment };
  return run;
}

function validateRunEnvironment(
  environment: Record<string, unknown>,
  report: Entry[]
) {
  assert.ok(
    environment && typeof environment === 'object',
    'Invalid benchmark environment'
  );
  validateRevisionMetadata(environment);
  validateArtifactMetadata(environment.artifacts);
  const profile = environment.profile as keyof typeof profiles;
  const validProfile =
    typeof profile === 'string' && Object.hasOwn(profiles, profile);
  assert.ok(validProfile, 'Invalid benchmark HTTP profile');
  assert.deepEqual(
    environment.http,
    profiles[profile],
    'Mismatched benchmark HTTP settings'
  );
  assert.ok(
    Array.isArray(environment.workloads),
    'Missing benchmark workload declarations'
  );
  assert.deepEqual(
    workloadKeys(environment.workloads),
    workloadKeys(workloads()),
    'Mismatched benchmark workload declarations'
  );
  const selected = environment.selectedWorkloads as Workload[];
  assert.ok(
    Array.isArray(selected) && selected.length > 0,
    'Missing selected benchmark workloads'
  );
  assert.equal(
    environment.plannedWorkloads,
    selected.length,
    'Mismatched planned benchmark workload count'
  );
  checkReport(report, selected, false);
}

function validateArtifactMetadata(artifacts: unknown) {
  const valid = artifacts && typeof artifacts === 'object';
  assert.ok(valid, 'Missing benchmark build fingerprints');
  const fingerprints = artifacts as Record<string, unknown>;
  for (const side of ['base', 'head']) {
    const fingerprint = fingerprints[side];
    assert.ok(
      typeof fingerprint === 'string',
      `Missing benchmark build fingerprint: ${side}`
    );
    assert.match(
      fingerprint,
      /^[\da-f]{64}$/,
      `Invalid benchmark build fingerprint: ${side}`
    );
  }
}

function validateRevisionMetadata(environment: Record<string, unknown>) {
  for (const key of ['base', 'head']) {
    const value = environment[key];
    assert.ok(typeof value === 'string', `Missing benchmark revision: ${key}`);
    assert.match(
      value,
      /^[\da-f]{40}(?:[\da-f]{24})?$/,
      `Invalid benchmark revision: ${key}`
    );
    assert.ok(!/^0+$/.test(value), `Invalid benchmark revision: ${key}`);
  }
  assert.ok(
    typeof environment.node === 'string',
    'Missing benchmark Node version'
  );
  assert.match(
    environment.node,
    /^v\d+\.\d+\.\d+/,
    'Invalid benchmark Node version'
  );
  const { version } = require('../../package-lock.json').packages[
    'node_modules/tinybench'
  ];
  assert.equal(environment.tinybench, version, 'Mismatched Tinybench version');
}

function workloadKeys(inputs: Workload[]) {
  const keys = inputs.map((workload) => {
    const parameters = Object.entries(workload.parameters).toSorted();
    const key = JSON.stringify([workload.name, parameters]);
    return key;
  });
  const sorted = keys.toSorted();
  return sorted;
}

function metricCounts(report: VerdictEntry[]): Counts {
  const counts: Counts = {};
  const verdicts = report.flatMap((entry) => Object.entries(entry.verdict));
  for (const [key, status] of verdicts) {
    const informational = key === 'p99Ms' && status === 'info';
    if (informational) continue;
    const totals: Record<string, number> = counts[key] ?? {
      pass: 0,
      fail: 0,
      inconclusive: 0
    };
    const validStatus =
      typeof status === 'string' && Object.hasOwn(totals, status);
    assert.ok(validStatus, 'Invalid benchmark verdict');
    totals[status]++;
    counts[key] = totals as Counts[string];
  }
  return counts;
}

function tableRow(cells: (string | number)[]) {
  const row = `| ${cells.join(' | ')} |`;
  return row;
}

if (require.main === module) {
  run().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
