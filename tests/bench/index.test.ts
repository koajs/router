import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import path from 'node:path';
import { it, type TestContext } from 'node:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import Koa from 'koa';
import profiles from './index.json';
import matchInputs from './match/index.json';
import dispatchInputs from './dispatch/index.json';
import { failedRequestOrigin, loopbackHost, loopbackOrigin } from './constants';

const root = path.resolve(__dirname, '../..');
const project = path.join(root, 'tsconfig.bench.json');
const registration = require.resolve('ts-node/register');

const configurationDefaults = {
  http: profiles,
  match: matchInputs,
  dispatch: dispatchInputs
};
const invalidConfigurations: ((
  config: typeof configurationDefaults
) => void)[] = [
  (config) => {
    config.match = [];
  },
  (config) => {
    config.dispatch = config.dispatch.concat(config.dispatch[0]);
  },
  (config) => {
    config.match[0].kind = 'unknown';
  },
  (config) => {
    Object.assign(config.match[0], { extra: true });
  },
  (config) => {
    Reflect.deleteProperty(config.dispatch[0], 'middlewareDepth');
  },
  (config) => {
    config.dispatch[0].middlewareDepth = -1;
  },
  (config) => {
    config.dispatch[0].middlewareDepth = 0.5;
  },
  (config) => {
    config.dispatch[0].middlewareDepth = Number.MAX_SAFE_INTEGER + 1;
  },
  (config) => {
    Object.assign(config.http.pullRequest, { extra: 1 });
  },
  (config) => {
    const extra: unknown[] = [];
    Object.assign(config, { extra });
  }
];

it('rejects an unrelated matched layer even when counts and method flags agree', async (context) => {
  const Router = require(path.join(root, 'dist/index.js'));
  const { measure } = require('./match/index.ts');
  context.mock.method(
    Router.prototype,
    'match',
    function (this: { stack: unknown[] }, _route: string, method: string) {
      const [first] = this.stack;
      const path = [first];
      const route = method === 'GET';
      const pathAndMethod = route ? path : [];
      const result = { path, pathAndMethod, route };
      return result;
    }
  );
  for (const kind of ['static', 'wrong-method']) {
    const parameters = { routeCount: 10, kind };
    await assert.rejects(measure(root, parameters), assert.AssertionError);
  }
});

it('rejects sample settings that differ from the validated harness profile', () => {
  const parameters = { routeCount: 10, kind: 'static' };
  const workload = { name: 'match', parameters };
  const settings = { ...configuration().http.full, requestsPerSecond: 0 };
  const input = JSON.stringify({ workload, settings });
  const result = cli(['--sample', root, input]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /HTTP profile/);
});

it('accepts configured sample workloads regardless of JSON property order', (context) => {
  const selected = configuration().match.find(
    (workload: { kind: string }) => workload.kind === 'missing'
  );
  assert.ok(selected);
  const { kind, routeCount } = selected;
  const parameters = { kind, routeCount };
  const input = JSON.stringify({ parameters, name: 'match' });
  const directory = benchmarkDirectory(context, 'bench-requested-workload-');
  const fixture = routerFixture(directory, 'requested');
  const result = cli(['--sample', fixture, input]);
  assert.equal(result.status, 0, result.stderr);
  const measurement = JSON.parse(result.stdout);
  assert.ok(measurement.metrics.matchUs > 0);
  const { calls, ...request } = JSON.parse(
    fs.readFileSync(path.join(fixture, 'request.json'), 'utf8')
  );
  assert.deepEqual(request, { route: '/missing', method: 'GET' });
  assert.ok(calls > 1, 'Expected matcher calls beyond the preflight');
});

it('budgets child execution for all four HTTP phases', () => {
  const { loadTimeout } = require('../utils/http');
  const profile = {
    requestsPerSecond: 25,
    connections: 16,
    warmupRequests: 1000,
    latencyRequests: 4000,
    capacityRequests: 50_000
  };
  assert.equal(loadTimeout(profile), 2_360_000);
  assert.equal(loadTimeout(profile, 1), 120_160);
  const doubledCapacity = { ...profile, capacityRequests: 100_000 };
  assert.equal(loadTimeout(doubledCapacity), 4_360_000);
  const excessiveCapacity = { ...profile, capacityRequests: 3_000_000_000 };
  assert.throws(
    () => loadTimeout(excessiveCapacity),
    /HTTP profile exceeds supported worker timeout/
  );
});

it('keeps match worker timeouts independent of HTTP profiles', () => {
  const { sampleTimeout } = require('./index.ts');
  const profile = {
    requestsPerSecond: 1,
    connections: 16,
    warmupRequests: 1000,
    latencyRequests: 3_000_000,
    capacityRequests: 50_000
  };
  assert.equal(sampleTimeout('match', profile), 180_000);
  assert.throws(
    () => sampleTimeout('dispatch', profile),
    /HTTP profile exceeds supported worker timeout/
  );
  const supported = {
    ...profile,
    requestsPerSecond: 1000,
    latencyRequests: 4000
  };
  assert.equal(sampleTimeout('dispatch', supported), 236_000);
});

it('forwards flag modes through every benchmark alias', () => {
  const output = path.join(root, 'coverage');
  fs.mkdirSync(output, { recursive: true });
  const directory = fs.mkdtempSync(path.join(output, 'bench-alias-'));
  const env = { ...process.env, BENCH_OUTPUT: directory };
  try {
    for (const name of ['benchmark', 'bench:all', 'benchmark:all']) {
      const command = `npm run ${name} -- --smoke unknown`;
      const result = spawnSync(command, {
        cwd: root,
        env,
        encoding: 'utf8',
        shell: true,
        timeout: 30_000
      });
      assert.equal(result.status, 1);
      assert.match(result.stderr, /Unknown component: unknown/);
    }
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

it('calibrates with six quiet controls and retains the largest observed difference', () => {
  const { calibrate } = require('./index.ts');
  const ratios = [1.03, 1 / 1.19, 1.101, 1.01, 1.02, 1.01];
  const tolerance = calibrate(['p99Ms'], (round: number) => {
    const p99Ms = Math.log(ratios[round - 1]);
    const change = { p99Ms };
    return change;
  });
  assert.equal(tolerance.p99Ms, Math.abs(Math.log(1 / 1.19)));
  const cpu = calibrate(['cpuUsPerRequest'], (round: number) => {
    const ratios = [1.09, 1.02, 1.03, 1.04, 1.01, 1.02];
    assert.ok(round <= 6);
    const cpuUsPerRequest = Math.log(ratios[round - 1]);
    const change = { cpuUsPerRequest };
    return change;
  });
  assert.equal(cpu.cpuUsPerRequest, Math.log(1.09));
});

it('marks late control noise inconclusive instead of permitting a repeatable slowdown', () => {
  const { calibrate, compareAttempts } = require('./index.ts');
  const ratios = [1.01, 1.02, 1.01, 1.5, 1.01, 1.02];
  const tolerance = calibrate(['matchUs'], (round: number) => {
    const matchUs = Math.log(ratios[round - 1]);
    const changes = { matchUs };
    return changes;
  });
  assert.equal(tolerance.matchUs, null);
  const comparison = compareAttempts(tolerance, () => matchPair(140));
  assert.equal(comparison.verdict.matchUs, 'inconclusive');
  assert.deepEqual(comparison.votes.matchUs, []);
});

it('rejects a single control outlier for every metric in either direction', () => {
  const { calibrate } = require('./index.ts');
  const keys = ['matchUs', 'p99Ms', 'requestsPerSec', 'cpuUsPerRequest'];
  const expected = {
    matchUs: null,
    p99Ms: null,
    requestsPerSec: null,
    cpuUsPerRequest: null
  };
  [1.5, 1 / 1.5].forEach((ratio) => {
    const outlier = Math.log(ratio);
    const tolerance = calibrate(keys, (round: number) => {
      const change = round === 1 ? outlier : 0;
      const changes = {
        matchUs: change,
        p99Ms: change,
        requestsPerSec: change,
        cpuUsPerRequest: change
      };
      return changes;
    });
    assert.deepEqual(tolerance, expected);
  });
});

it('marks noisy calibration inconclusive rather than passing', () => {
  const { calibrate, compareAttempts } = require('./index.ts');
  const tolerance = calibrate(['matchUs'], (round: number) => {
    const matchUs = round <= 2 ? 0 : Math.log(1.5);
    const change = { matchUs };
    return change;
  });
  assert.equal(tolerance.matchUs, null);
  const result = compareAttempts(tolerance, () => matchPair(180));
  assert.equal(result.verdict.matchUs, 'inconclusive');
});

it('requires both comparison orders and two confirming votes for regressions', () => {
  const { compareAttempts } = require('./index.ts');
  const matchUs = Math.log(1.1);
  const tolerance = { matchUs };
  const regression = compareAttempts(tolerance, () => matchPair(120));
  assert.equal(regression.verdict.matchUs, 'fail');
  assert.deepEqual(regression.votes.matchUs, [true, true]);
  const balanced = compareAttempts(tolerance, (round: number) =>
    matchPair(round % 2 ? 120 : 90)
  );
  assert.equal(balanced.verdict.matchUs, 'pass');
  assert.deepEqual(balanced.votes.matchUs, [false]);
  const transient = compareAttempts(tolerance, (round: number) =>
    matchPair(round <= 2 ? 120 : 100)
  );
  assert.equal(transient.verdict.matchUs, 'pass');
  assert.deepEqual(transient.votes.matchUs, [true, false, false]);
});

it('reports HTTP p99 as informational without retrying its slowdowns', () => {
  const { compareAttempts, render, selectWorkloads } = require('./index.ts');
  const tolerance = { p99Ms: 0.1, requestsPerSec: 0.1, cpuUsPerRequest: 0.1 };
  const base = { p99Ms: 1, requestsPerSec: 1000, cpuUsPerRequest: 10 };
  const head = { ...base, p99Ms: 100 };
  const p99Ms = Math.log(100);
  const changes = { p99Ms, requestsPerSec: 0, cpuUsPerRequest: 0 };
  const pair = { base, head, changes };
  const comparison = compareAttempts(tolerance, () => pair);
  assert.equal(comparison.verdict.p99Ms, 'info');
  assert.equal(comparison.verdict.requestsPerSec, 'pass');
  assert.equal(comparison.verdict.cpuUsPerRequest, 'pass');
  assert.deepEqual(comparison.votes.p99Ms, []);
  assert.equal(comparison.attempts.length, 1);
  const [workload] = selectWorkloads('dispatch', '0');
  const entry = { workload, tolerance, ...comparison };
  const summary = render([entry], 'passed', 1);
  assert.match(summary, /p99 from scheduled start \(ms\) \| 1 \| 100 \|/);
  assert.match(summary, /\| — \| 1 \| info \|/);
  assert.doesNotMatch(summary, /Insufficient evidence for p99/);
});

it('allows zero CPU only in smoke checks and validates HTTP resource consistency', () => {
  const { validateMetrics, validateResources } = require('./index.ts');
  const metrics = { p99Ms: 2, requestsPerSec: 5000, cpuUsPerRequest: 0 };
  validateMetrics('dispatch', metrics, { allowZeroCpu: true });
  assert.throws(
    () => validateMetrics('dispatch', metrics),
    /invalid cpuUsPerRequest/
  );
  const resources = {
    requests: 10,
    userUs: 80,
    systemUs: 20,
    cpuUsPerRequest: 10
  };
  const positiveMetrics = { ...metrics, cpuUsPerRequest: 10 };
  const measurement = {
    metrics: positiveMetrics,
    resources,
    peakRssMiB: 64
  };
  validateResources('dispatch', measurement);
  assert.throws(() =>
    validateResources('dispatch', { ...measurement, peakRssMiB: 0 })
  );
  assert.throws(() =>
    validateResources('dispatch', { ...measurement, metrics })
  );
});

it('rejects incomplete reports, invalid verdicts, regressions and absent conclusive evidence', () => {
  const { checkReport, workloads } = require('./index.ts');
  const report = workloads().map((workload: { name: string }) => {
    const verdict =
      workload.name === 'match'
        ? { matchUs: 'pass' }
        : {
            p99Ms: 'inconclusive',
            requestsPerSec: 'pass',
            cpuUsPerRequest: 'pass'
          };
    const entry = { workload, verdict };
    return entry;
  });
  assert.doesNotThrow(() => checkReport(report));
  const invalidType = JSON.parse(JSON.stringify(report));
  invalidType[0].verdict.matchUs = ['pass'];
  assert.throws(() => checkReport(invalidType), /Invalid benchmark verdict/);
  assert.throws(() => checkReport(report.slice(1)), /Missing or duplicate/);
  assert.throws(
    () => checkReport(report.concat(report[0])),
    /Missing or duplicate/
  );
  const missing = structuredClone(report);
  missing[0].verdict = {};
  assert.throws(() => checkReport(missing), /Missing benchmark verdicts/);
  for (const status of ['unknown', 'fail', 'inconclusive', 'info']) {
    const invalid = structuredClone(report);
    invalid.forEach((entry: { verdict: Record<string, string> }) => {
      if ('matchUs' in entry.verdict) entry.verdict.matchUs = status;
    });
    assert.throws(() => checkReport(invalid));
  }
});

it('requires conclusive HTTP capacity and CPU despite informational p99', () => {
  const { checkReport, selectWorkloads } = require('./index.ts');
  const expected = selectWorkloads('dispatch');
  const report = expected.map((workload: object) => {
    const verdict = {
      p99Ms: 'info',
      requestsPerSec: 'pass',
      cpuUsPerRequest: 'pass'
    };
    const entry = { workload, verdict };
    return entry;
  });
  assert.doesNotThrow(() => checkReport(report, expected));
  const failures = [
    { metric: 'requestsPerSec', status: 'fail' },
    { metric: 'cpuUsPerRequest', status: 'fail' },
    { metric: 'requestsPerSec', status: 'inconclusive' },
    { metric: 'cpuUsPerRequest', status: 'inconclusive' }
  ];
  for (const { metric, status } of failures) {
    const invalid = structuredClone(report);
    invalid.forEach((entry: { verdict: Record<string, string> }) => {
      if (metric in entry.verdict) entry.verdict[metric] = status;
    });
    assert.throws(() => checkReport(invalid, expected));
  }
});

it('selects one indexed workload within its component', () => {
  const { selectWorkloads, workloads } = require('./index.ts');
  const config = configuration();
  assert.deepEqual(selectWorkloads(), workloads());
  assert.equal(selectWorkloads('match').length, config.match.length);
  const matching = selectWorkloads('match', '1');
  assert.equal(matching.length, 1);
  assert.equal(matching[0].name, 'match');
  assert.deepEqual(matching[0].parameters, config.match[1]);
  const dispatch = selectWorkloads('dispatch', '0');
  assert.equal(dispatch.length, 1);
  assert.equal(dispatch[0].name, 'dispatch');
  assert.deepEqual(dispatch[0].parameters, config.dispatch[0]);
});

it('rejects invalid workload indexes before measurement', () => {
  const { selectWorkloads } = require('./index.ts');
  for (const index of ['-1', '1.5', '01', '', 'NaN', '99999999999999999999']) {
    assert.throws(() => selectWorkloads('match', index), /workload index/);
  }
  assert.throws(() => selectWorkloads(undefined, '0'), /component/);
  assert.throws(() => selectWorkloads('unknown', '0'), /Unknown component/);
});

it('runs a single-workload comparison through the CLI', (context) => {
  const roots = { base: root, head: root };
  const { result, directory } = comparisonRun(context, false, roots, [
    'match',
    '1'
  ]);
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(
    fs.readFileSync(path.join(directory, 'report.json'), 'utf8')
  );
  const parameters = configuration().match[1];
  const workload = { name: 'match', parameters };
  assert.equal(report.length, 1);
  assert.deepEqual(report[0].workload, workload);
  const summary = fs.readFileSync(path.join(directory, 'summary.md'), 'utf8');
  assert.match(summary, /1 of 1 workloads completed/);
  assert.match(summary, /selected workloads completed; suite evidence pending/);
});

it('rejects unknown CLI modes and components before measuring', () => {
  for (const args of [
    ['--unknown'],
    ['.', '.', 'unknown'],
    ['.', '.', 'match', '-1'],
    ['--smoke', 'unknown'],
    []
  ]) {
    const result = cli(args);
    assert.equal(result.status, 1, result.stdout + result.stderr);
  }
});

it('uses identical HTTP profiles for push and pull-request comparisons', () => {
  const source = `process.stdout.write(JSON.stringify(require('./tests/utils/http.ts').settings))`;
  const profiles = require('./index.json');
  ['push', 'pull_request'].forEach((event) => {
    const env = {
      ...process.env,
      GITHUB_ACTIONS: 'true',
      GITHUB_EVENT_NAME: event,
      TS_NODE_PROJECT: project
    };
    const result = spawnSync(
      process.execPath,
      ['--require', registration, '-e', source],
      { cwd: root, env, encoding: 'utf8' }
    );
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), profiles.pullRequest);
  });
});

it('checks complete component artifacts through the CLI', () => {
  const { workloads } = require('./index.ts');
  const output = path.join(root, 'coverage');
  fs.mkdirSync(output, { recursive: true });
  const directory = fs.mkdtempSync(path.join(output, 'bench-check-'));
  try {
    const all = workloads();
    const environment = reportEnvironment(all);
    writeComponentReports(directory, all, environment);
    fs.rmSync(path.join(directory, 'run-dispatch'), { recursive: true });
    const result = cli(['--check', directory]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Missing or duplicate/);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

it('aggregates individual workload artifacts and rejects a missing shard', (context) => {
  const { workloads } = require('./index.ts');
  const directory = benchmarkDirectory(context, 'bench-shards-');
  const all = workloads();
  const environment = reportEnvironment(all);
  writeComponentReports(directory, all, environment, true);
  assert.equal(fs.readdirSync(directory).length, all.length);
  const accepted = cli(['--check', directory]);
  assert.equal(accepted.status, 0, accepted.stderr);
  fs.rmSync(path.join(directory, 'run-match-0'), { recursive: true });
  const rejected = cli(['--check', directory]);
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, /Missing or duplicate benchmark workloads/);
});

it('rejects a single inconclusive enforced metric in otherwise passing artifacts', (context) => {
  const { workloads } = require('./index.ts');
  const directory = benchmarkDirectory(context, 'bench-inconclusive-');
  const all = workloads();
  const environment = reportEnvironment(all);
  const cases = [
    { component: 'match', metric: 'matchUs' },
    { component: 'dispatch', metric: 'cpuUsPerRequest' },
    { component: 'dispatch', metric: 'requestsPerSec' }
  ];
  writeComponentReports(directory, all, environment);
  const accepted = cli(['--check', directory]);
  assert.equal(accepted.status, 0, accepted.stderr);
  for (const { component, metric } of cases) {
    writeComponentReports(directory, all, environment);
    const filename = path.join(directory, `run-${component}/report.json`);
    const report = JSON.parse(fs.readFileSync(filename, 'utf8'));
    report[0].verdict[metric] = 'inconclusive';
    fs.writeFileSync(filename, JSON.stringify(report));
    const rejected = cli(['--check', directory]);
    assert.equal(rejected.status, 1, rejected.stdout + rejected.stderr);
    assert.match(rejected.stderr, /Insufficient evidence for/);
  }
});

it('rejects component artifacts from different Node patch versions', (context) => {
  const { workloads } = require('./index.ts');
  const directory = benchmarkDirectory(context, 'bench-node-version-');
  const all = workloads();
  const environment = { ...reportEnvironment(all), node: 'v26.13.1' };
  writeComponentReports(directory, all, environment);
  const accepted = cli(['--check', directory]);
  assert.equal(accepted.status, 0, accepted.stderr);
  assertMismatchedEnvironment(directory, { node: 'v26.14.0' });
});

it('rejects component artifacts from different revision pairs or router builds', () => {
  const { workloads } = require('./index.ts');
  const output = path.join(root, 'coverage');
  fs.mkdirSync(output, { recursive: true });
  const directory = fs.mkdtempSync(path.join(output, 'bench-environment-'));
  const all = workloads();
  const environment = reportEnvironment(all);
  try {
    writeComponentReports(directory, all, environment);
    const accepted = cli(['--check', directory]);
    assert.equal(accepted.status, 0, accepted.stderr);
    const otherBase = 'c'.repeat(40);
    const otherBuild = 'c'.repeat(64);
    const artifacts = { ...environment.artifacts, head: otherBuild };
    for (const changed of [{ base: otherBase }, { artifacts }]) {
      writeComponentReports(directory, all, environment);
      assertMismatchedEnvironment(directory, changed);
    }
    assertInvalidEnvironments(directory, all, environment);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

it('loads a built router without requiring a benchmark harness in that checkout', () => {
  const { runSample } = require('./index.ts');
  const output = path.join(root, 'coverage');
  fs.mkdirSync(output, { recursive: true });
  const directory = fs.mkdtempSync(path.join(output, 'bench-baseline-'));
  try {
    const base = routerFixture(directory, 'base');
    const [parameters] = configuration().match;
    const workload = { name: 'match', parameters };
    const result = runSample(base, workload);
    assert.ok(result.metrics.matchUs > 0);
    assert.equal(
      fs.readFileSync(path.join(base, 'loaded.txt'), 'utf8'),
      'base'
    );
    const request = JSON.parse(
      fs.readFileSync(path.join(base, 'request.json'), 'utf8')
    );
    assert.ok(request.calls > 1, 'Expected matcher calls beyond the preflight');
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

it('writes usable CPU profiles for both router revisions', () => {
  const { profilesFor } = require('./index.ts');
  const output = path.join(root, 'coverage');
  fs.mkdirSync(output, { recursive: true });
  const directory = fs.mkdtempSync(path.join(output, 'bench-profile-'));
  try {
    const base = routerFixture(directory, 'base');
    const head = routerFixture(directory, 'head');
    const roots = { base, head };
    const [parameters] = configuration().match;
    const workload = { name: 'match', parameters };
    profilesFor(roots, workload, directory, 0);
    (['base', 'head'] as const).forEach((side) => {
      const filename = path.join(directory, `match-0-${side}.cpuprofile`);
      const profile = JSON.parse(fs.readFileSync(filename, 'utf8'));
      assert.ok(profile.nodes.length > 0);
      assert.ok(profile.samples.length > 0);
      assert.ok(profile.endTime > profile.startTime);
      const loaded = path.join(roots[side], 'loaded.txt');
      assert.equal(fs.readFileSync(loaded, 'utf8'), side);
    });
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

it('continues all comparisons when optional CPU profiling fails', (context) => {
  const { result, directory } = comparisonRun(context);
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(
    fs.readFileSync(path.join(directory, 'report.json'), 'utf8')
  );
  assert.equal(report.length, configuration().match.length);
  const errors = fs
    .readFileSync(path.join(directory, 'profile-errors.jsonl'), 'utf8')
    .trim()
    .split('\n');
  assert.equal(errors.length, report.length * 2);
  assert.match(JSON.parse(errors[0]).error, /profiling unavailable/);
  const profiles = fs
    .readdirSync(directory)
    .filter((name) => name.endsWith('.cpuprofile'));
  assert.deepEqual(profiles, []);
});

it('alternates checkout sampling order in the comparison log', (context) => {
  const fixtures = benchmarkDirectory(context, 'bench-order-');
  const base = routerFixture(fixtures, 'base');
  const head = routerFixture(fixtures, 'head');
  const roots = { base, head };
  const { result, directory } = comparisonRun(context, false, roots);
  assert.equal(result.status, 0, result.stderr);
  const samples = fs.readFileSync(
    path.join(directory, 'samples.jsonl'),
    'utf8'
  );
  const records = samples
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  const compared = records.filter((record) => record.phase === 'comparison');
  const first = compared.slice(0, 4);
  assert.deepEqual(
    first.map((record) => record.side),
    ['base', 'head', 'head', 'base']
  );
  assert.deepEqual(
    first.map((record) => record.root),
    [base, head, head, base]
  );
});

it('identifies changed router builds even when their commit SHA stays the same', (context) => {
  const fixtures = benchmarkDirectory(context, 'bench-build-identity-');
  const base = routerFixture(fixtures, 'base');
  const head = routerFixture(fixtures, 'head');
  const roots = { base, head };
  const first = comparisonRun(context, false, roots);
  assert.equal(first.result.status, 0, first.result.stderr);
  const before = JSON.parse(
    fs.readFileSync(path.join(first.directory, 'environment.json'), 'utf8')
  );
  assert.ok(before.artifacts, 'Missing built-router fingerprints');
  assert.notEqual(before.artifacts.base, before.artifacts.head);
  fs.appendFileSync(
    path.join(base, 'dist/index.js'),
    '\n// uncommitted build change\n'
  );
  const second = comparisonRun(context, false, roots);
  assert.equal(second.result.status, 0, second.result.stderr);
  const after = JSON.parse(
    fs.readFileSync(path.join(second.directory, 'environment.json'), 'utf8')
  );
  assert.equal(after.base, before.base);
  assert.equal(after.head, before.head);
  assert.notEqual(after.artifacts.base, before.artifacts.base);
  assert.equal(after.artifacts.head, before.artifacts.head);
});

it('identifies changed installed production dependencies without a build change', (context) => {
  const fixtures = benchmarkDirectory(context, 'bench-dependency-identity-');
  const base = routerFixture(fixtures, 'base');
  const head = routerFixture(fixtures, 'head');
  dependencyFixture(base, '1.0.0');
  dependencyFixture(head, '1.0.0');
  const roots = { base, head };
  const first = comparisonRun(context, false, roots);
  assert.equal(first.result.status, 0, first.result.stderr);
  const before = JSON.parse(
    fs.readFileSync(path.join(first.directory, 'environment.json'), 'utf8')
  );
  dependencyFixture(base, '2.0.0');
  const second = comparisonRun(context, false, roots);
  assert.equal(second.result.status, 0, second.result.stderr);
  const after = JSON.parse(
    fs.readFileSync(path.join(second.directory, 'environment.json'), 'utf8')
  );
  assert.equal(after.base, before.base);
  assert.notEqual(after.artifacts.base, before.artifacts.base);
  assert.equal(after.artifacts.head, before.artifacts.head);
});

it('reports inconclusive selections as completed with suite evidence pending', (context) => {
  const { result, directory } = comparisonRun(context, true);
  assert.equal(result.status, 0, result.stderr);
  const summary = fs.readFileSync(path.join(directory, 'summary.md'), 'utf8');
  assert.match(summary, /selected workloads completed; suite evidence pending/);
  assert.doesNotMatch(summary, /\*\*passed\*\*/);
  assert.match(summary, /Insufficient evidence for Match/);
});

function comparisonRun(
  context: TestContext,
  noise = false,
  roots = { base: root, head: root },
  selection = ['match']
) {
  const directory = benchmarkDirectory(
    context,
    'bench-comparison with spaces-'
  );
  const preload = path.join(directory, 'sample.cjs');
  fs.writeFileSync(preload, comparisonPreload());
  const collectProfiles = String(!noise);
  const testNoise = String(noise);
  const nodeOptions = `--require ${JSON.stringify(preload)}`;
  const env = {
    BENCH_OUTPUT: directory,
    BENCH_PROFILES: collectProfiles,
    BENCH_TEST_NOISE: testNoise,
    GITHUB_STEP_SUMMARY: 'inherited-workflow-summary',
    GITHUB_OUTPUT: 'inherited-workflow-output',
    NODE_OPTIONS: nodeOptions
  };
  const result = cli([roots.base, roots.head, ...selection], env);
  const run = fs.readdirSync(directory).find((name) => name.startsWith('run-'));
  assert.ok(run, result.stderr);
  const artifacts = path.join(directory, run);
  const comparison = { result, directory: artifacts };
  return comparison;
}

function benchmarkDirectory(context: TestContext, prefix: string) {
  const output = path.join(root, 'coverage');
  fs.mkdirSync(output, { recursive: true });
  const directory = fs.mkdtempSync(path.join(output, prefix));
  context.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function routerFixture(directory: string, side: string) {
  const fixture = path.join(directory, side);
  const build = path.join(fixture, 'dist');
  fs.mkdirSync(build, { recursive: true });
  const original = JSON.stringify(path.join(root, 'dist/index.js'));
  const marker = JSON.stringify(path.join(fixture, 'loaded.txt'));
  const requestFile = JSON.stringify(path.join(fixture, 'request.json'));
  const name = JSON.stringify(side);
  const source = `
const Router = require(${original});
const fs = require('node:fs');
let request;
let calls = 0;
process.once('exit', () => {
  const result = JSON.stringify({ ...request, calls });
  fs.writeFileSync(${requestFile}, result);
});
module.exports = class FixtureRouter extends Router {
  constructor() {
    super();
    fs.appendFileSync(${marker}, ${name});
  }
  match(route, method) {
    if (calls === 0) request = { route, method };
    calls++;
    return super.match(route, method);
  }
};
`;
  fs.writeFileSync(path.join(build, 'index.js'), source);
  return fixture;
}

function dependencyFixture(directory: string, version: string) {
  const dependencies = { 'bench-dependency': '*' };
  const manifest = { name: 'bench-fixture', version: '1.0.0', dependencies };
  fs.writeFileSync(
    path.join(directory, 'package.json'),
    JSON.stringify(manifest)
  );
  const dependency = path.join(directory, 'node_modules/bench-dependency');
  fs.mkdirSync(dependency, { recursive: true });
  const installed = { name: 'bench-dependency', version };
  fs.writeFileSync(
    path.join(dependency, 'package.json'),
    JSON.stringify(installed)
  );
}

function comparisonPreload() {
  const source = `
const workflowOutput = process.env.GITHUB_STEP_SUMMARY || process.env.GITHUB_OUTPUT;
if (workflowOutput) throw new Error('Test child inherited workflow output paths');
const childProcess = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const execute = childProcess.execFileSync;
let sample = 0;
childProcess.execFileSync = (file, args, options) => {
  if (args.includes('--cpu-prof')) {
    const directory = args[args.indexOf('--cpu-prof-dir') + 1];
    const filename = args[args.indexOf('--cpu-prof-name') + 1];
    fs.writeFileSync(path.join(directory, filename), 'partial profile');
    throw new Error('profiling unavailable');
  }
  if (!args.includes('--sample')) return execute(file, args, options);
  const matchUs = process.env.BENCH_TEST_NOISE === 'true' ? 1 + sample++ % 2 : 1;
  return JSON.stringify({ metrics: { matchUs } });
};
`;
  return source;
}

function reportEnvironment(workloads: { name: string }[]) {
  const { version: node } = process;
  const { full: http } = configuration().http;
  const base = 'a'.repeat(40);
  const head = 'b'.repeat(40);
  const baseBuild = 'a'.repeat(64);
  const headBuild = 'b'.repeat(64);
  const artifacts = { base: baseBuild, head: headBuild };
  const environment = {
    base,
    head,
    artifacts,
    node,
    tinybench: '6.2.5',
    profile: 'full',
    http,
    workloads
  };
  return environment;
}

function assertMismatchedEnvironment(directory: string, changed: object) {
  const filename = path.join(directory, 'run-match/environment.json');
  const current = JSON.parse(fs.readFileSync(filename, 'utf8'));
  const wrong = { ...current, ...changed };
  fs.writeFileSync(filename, JSON.stringify(wrong));
  const rejected = cli(['--check', directory]);
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, /Mismatched benchmark environments/);
}

function assertInvalidEnvironments(
  directory: string,
  workloads: { name: string }[],
  environment: object
) {
  const selectedWorkloads: unknown[] = [];
  const emptyWorkloads: unknown[] = [];
  const invalidProfile = ['full'];
  const missingArtifacts = {};
  const invalidArtifacts = { base: 'invalid', head: 'invalid' };
  const invalid = [
    { ...environment, base: null, head: null, http: null },
    { ...environment, artifacts: undefined },
    { ...environment, artifacts: null },
    { ...environment, artifacts: missingArtifacts },
    { ...environment, artifacts: invalidArtifacts },
    { ...environment, selectedWorkloads },
    { ...environment, plannedWorkloads: 1 },
    { ...environment, workloads: emptyWorkloads },
    { ...environment, profile: 'unknown' },
    { ...environment, profile: invalidProfile },
    { ...environment, profile: null }
  ];
  for (const metadata of invalid) {
    writeComponentReports(directory, workloads, metadata);
    const result = cli(['--check', directory]);
    assert.equal(result.status, 1, result.stdout + result.stderr);
  }
}

function writeComponentReports(
  directory: string,
  all: { name: string }[],
  environment: object,
  individual = false
) {
  const reports: Record<
    string,
    { workload: { name: string }; verdict: object }[]
  > = {};
  all.forEach((workload, index) => {
    const { name } = workload;
    const key = individual ? `${name}-${index}` : name;
    const verdict =
      name === 'match'
        ? { matchUs: 'pass' }
        : { p99Ms: 'info', requestsPerSec: 'pass', cpuUsPerRequest: 'pass' };
    const entry = { workload, verdict };
    reports[key] ??= [];
    const entries = reports[key];
    entries[entries.length] = entry;
  });
  for (const [name, entries] of Object.entries(reports)) {
    const run = path.join(directory, 'run-' + name);
    fs.mkdirSync(run, { recursive: true });
    const selectedWorkloads = entries.map(({ workload }) => workload);
    const { length: plannedWorkloads } = entries;
    const metadata = { selectedWorkloads, plannedWorkloads, ...environment };
    fs.writeFileSync(path.join(run, 'report.json'), JSON.stringify(entries));
    fs.writeFileSync(
      path.join(run, 'environment.json'),
      JSON.stringify(metadata)
    );
  }
}

function matchPair(headUs: number) {
  const base = { matchUs: 100 };
  const head = { matchUs: headUs };
  const matchUs = Math.log(headUs / 100);
  const changes = { matchUs };
  const pair = { base, head, changes };
  return pair;
}

function cli(args: string[], environment: NodeJS.ProcessEnv = {}) {
  const command = [
    '--require',
    registration,
    path.join(__dirname, 'index.ts'),
    ...args
  ];
  const env = {
    ...process.env,
    ...environment,
    GITHUB_STEP_SUMMARY: '',
    GITHUB_OUTPUT: '',
    TS_NODE_PROJECT: project
  };
  const result = spawnSync(process.execPath, command, {
    cwd: root,
    env,
    encoding: 'utf8',
    timeout: 30000
  });
  return result;
}

function configuration() {
  const config = structuredClone(configurationDefaults);
  return config;
}

it('validates the configured suite before constructing workloads', () => {
  const { workloads } = require('./index.ts');
  const custom = configuration();
  custom.match = [{ routeCount: 1, kind: 'static' }];
  custom.dispatch = [{ routeCount: 2, kind: 'nested', middlewareDepth: 0 }];
  for (const config of [configuration(), custom]) {
    const selected = workloads(config);
    const matching = config.match.map((parameters: unknown) => ({
      name: 'match',
      parameters
    }));
    const dispatching = config.dispatch.map((parameters: unknown) => ({
      name: 'dispatch',
      parameters
    }));
    const expected = matching.concat(dispatching);
    assert.deepEqual(selected, expected);
  }
});

it('normalizes server CPU by completed requests and rejects invalid counters', () => {
  const { cpuMetrics } = require('../utils/http');
  const expected = {
    requests: 10000,
    userUs: 80000,
    systemUs: 20000,
    cpuUsPerRequest: 10
  };
  assert.deepEqual(cpuMetrics({ user: 80000, system: 20000 }, 10000), expected);
  assert.equal(cpuMetrics({ user: 0, system: 0 }, 1).cpuUsPerRequest, 0);
  [-1, NaN, Infinity].forEach((value) => {
    assert.throws(() => cpuMetrics({ user: value, system: 0 }, 1));
    assert.throws(() => cpuMetrics({ user: 0, system: value }, 1));
  });
  [0, -1, 1.5, Infinity, Number.MAX_SAFE_INTEGER + 1].forEach((count) => {
    assert.throws(() => cpuMetrics({ user: 1, system: 1 }, count));
  });
});

it('counts all four HTTP phases and preserves exact Tinybench sample counts', async () => {
  const { http } = require('../utils/http');
  const { dispatch } = require('./dispatch/index.ts');
  const parameters = { routeCount: 5, kind: 'nested', middlewareDepth: 1 };
  const profile = {
    requestsPerSecond: 1000,
    connections: 2,
    warmupRequests: 3,
    latencyRequests: 4,
    capacityRequests: 5
  };
  const result = await http(root, dispatch, parameters, {
    maximum: 2,
    profile
  });
  assert.equal(result.resources.requests, 8);
  assert.equal(result.paced.latency.samplesCount, 2);
  assert.equal(result.capacity.latency.samplesCount, 2);
  assert.ok(result.metrics.p99Ms > 0);
  assert.ok(result.metrics.requestsPerSec > 0);
  assert.equal(
    result.metrics.cpuUsPerRequest,
    result.resources.cpuUsPerRequest
  );
  assert.ok(result.peakRssMiB > 0);
});

it('rejects wrong handlers, HTTP errors, and releases the failed server port', async () => {
  const { http } = require('../utils/http');
  for (const status of [200, 404, 500]) {
    let port = 0;
    const endpoint = (app: Koa) => {
      app.use((ctx) => {
        port = ctx.req.socket.localPort ?? 0;
        ctx.status = status;
        ctx.body = 'wrong handler';
      });
      const request = { route: '/', body: 'expected handler' };
      return request;
    };
    const bodyFailure =
      /AssertionError \[ERR_ASSERTION\][\s\S]*'wrong handler'[\s\S]*'expected handler'/;
    const statusFailure = new RegExp(
      `AssertionError \\[ERR_ASSERTION\\][\\s\\S]*${status} !== 200`
    );
    const stderr = status === 200 ? bodyFailure : statusFailure;
    await assert.rejects(http(root, endpoint, {}, { maximum: 1 }), {
      code: 1,
      stderr
    });
    assert.ok(port > 0);
    const server = createServer();
    server.listen(port, loopbackHost);
    await once(server, 'listening');
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve()))
    );
  }
});

it('propagates load-generator child failures', async () => {
  const { runLoadGenerator } = require('../utils/http');
  await assert.rejects(
    runLoadGenerator(failedRequestOrigin, 'invalid JSON'),
    /Command failed/
  );
});

it('rejects malformed JSON from a successful load-generator child', async (context) => {
  const { runLoadGenerator } = require('../utils/http');
  const directory = benchmarkDirectory(context, 'bench-invalid-output-');
  const preload = path.join(directory, 'output.cjs');
  const source = `
process.stdin.resume();
process.stdin.once('end', () => {
  process.stdout.write('invalid JSON');
  process.exit(0);
});
`;
  fs.writeFileSync(preload, source);
  const inherited = process.env.NODE_OPTIONS;
  context.after(() => {
    if (inherited === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = inherited;
  });
  process.env.NODE_OPTIONS = `--require ${JSON.stringify(preload)}`;
  await assert.rejects(
    runLoadGenerator(failedRequestOrigin, '{}'),
    SyntaxError
  );
});

it('rejects fractional, unsafe, and non-positive configuration counts', () => {
  const { workloads } = require('./index.ts');
  const invalid = [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, Infinity, NaN];
  invalid.forEach((value) => {
    const config = configuration();
    config.http.full.connections = value;
    assert.throws(() => workloads(config), /Invalid benchmark configuration/);
    config.http.full.connections = 16;
    config.match[0].routeCount = value;
    assert.throws(() => workloads(config), /Invalid benchmark configuration/);
  });
});

it('rejects malformed profiles and ambiguous workloads', () => {
  const { workloads } = require('./index.ts');
  invalidConfigurations.forEach((mutate) => {
    const config = configuration();
    mutate(config);
    assert.throws(() => workloads(config), /Invalid benchmark configuration/);
  });
});

it('constructs the intended matching outcome for every configured workload', () => {
  const { fixture } = require('./match/index.ts');
  const workloads = configuration().match;
  workloads.forEach((parameters: { kind: string; routeCount: number }) => {
    const { router, route, method } = fixture(root, parameters);
    const result = router.match(route, method);
    const missing = parameters.kind === 'missing';
    const wrongMethod = parameters.kind === 'wrong-method';
    assert.equal(router.stack.length, parameters.routeCount);
    assert.equal(result.path.length, missing ? 0 : 1);
    assert.equal(result.pathAndMethod.length, missing || wrongMethod ? 0 : 1);
    assert.equal(result.route, !missing && !wrongMethod);
    const expectedLayer = router.stack.at(-1);
    const pathLayer = missing ? undefined : expectedLayer;
    const methodLayer = missing || wrongMethod ? undefined : expectedLayer;
    assert.equal(result.path[0], pathLayer);
    assert.equal(result.pathAndMethod[0], methodLayer);
  });
});

it('dispatches the configured route, captures, and middleware chain', async () => {
  const { dispatch } = require('./dispatch/index.ts');
  for (const parameters of configuration().dispatch) {
    const app = new Koa();
    const request = dispatch(app, root, parameters);
    const server = createServer(app.callback());
    server.listen(0, loopbackHost);
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    try {
      const response = await fetch(
        `${loopbackOrigin}:${address.port}${request.route}`
      );
      assert.equal(response.status, 200);
      const body = await response.text();
      assert.equal(body, request.body);
      const actual = JSON.parse(body);
      assert.equal(actual.route, parameters.routeCount - 1);
      assert.equal(actual.middlewareDepth, parameters.middlewareDepth);
      const captured = parameters.kind === 'parameter' ? 'hello' : '';
      const value = parameters.kind === 'wildcard' ? 'hello/world' : captured;
      assert.equal(actual.value, value);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve()))
      );
    }
  }
});
