import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import path from 'node:path';
import { it, type TestContext } from 'node:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import Koa from 'koa';

const root = path.resolve(__dirname, '../..');
const project = path.join(root, 'tsconfig.bench.json');
const registration = require.resolve('ts-node/register');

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

it('accepts configured sample workloads regardless of JSON property order', () => {
  const [{ kind, routeCount }] = configuration().match;
  const parameters = { kind, routeCount };
  const input = JSON.stringify({ parameters, name: 'match' });
  const result = cli(['--sample', root, input]);
  assert.equal(result.status, 0, result.stderr);
  const measurement = JSON.parse(result.stdout);
  assert.ok(measurement.metrics.matchUs > 0);
});

it('budgets child execution for all paced requests', () => {
  const { loadTimeout } = require('../utils/http');
  const profile = {
    requestsPerSecond: 25,
    connections: 16,
    warmupRequests: 1000,
    latencyRequests: 4000,
    capacityRequests: 50_000
  };
  assert.equal(loadTimeout(profile), 320_000);
  assert.equal(loadTimeout(profile, 1), 120_080);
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
  assert.equal(sampleTimeout('dispatch', supported), 185_000);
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

it('calibrates with three quiet controls and retains the largest observed difference', () => {
  const { calibrate } = require('./index.ts');
  const ratios = [1.296, 1 / 1.594, 1.101, 1.01, 1.02, 1.01];
  const tolerance = calibrate(['p99Ms'], (round: number) => {
    const p99Ms = Math.log(ratios[round - 1]);
    const change = { p99Ms };
    return change;
  });
  assert.equal(tolerance.p99Ms, Math.abs(Math.log(1 / 1.594)));
  const cpu = calibrate(['cpuUsPerRequest'], (round: number) => {
    const ratios = [1.11, 1.02, 1.03, 1.04, 1.01, 1.02];
    assert.ok(round <= 6);
    const cpuUsPerRequest = Math.log(ratios[round - 1]);
    const change = { cpuUsPerRequest };
    return change;
  });
  assert.equal(cpu.cpuUsPerRequest, Math.log(1.11));
});

it('retains late control noise after three initially quiet rounds', () => {
  const { calibrate } = require('./index.ts');
  const ratios = [1.01, 1.02, 1.01, 1.5, 1.01, 1.02];
  const tolerance = calibrate(['p99Ms'], (round: number) => {
    const p99Ms = Math.log(ratios[round - 1]);
    const changes = { p99Ms };
    return changes;
  });
  assert.equal(tolerance.p99Ms, Math.log(1.5));
});

it('marks noisy calibration inconclusive rather than passing', () => {
  const { calibrate, compareAttempts } = require('./index.ts');
  const tolerance = calibrate(['p99Ms'], (round: number) => {
    const p99Ms = round <= 2 ? 0 : Math.log(1.5);
    const change = { p99Ms };
    return change;
  });
  assert.equal(tolerance.p99Ms, null);
  const result = compareAttempts(tolerance, () => p99Pair(180));
  assert.equal(result.verdict.p99Ms, 'inconclusive');
});

it('requires both comparison orders and two confirming votes for regressions', () => {
  const { compareAttempts } = require('./index.ts');
  const p99Ms = Math.log(1.1);
  const tolerance = { p99Ms };
  const regression = compareAttempts(tolerance, () => p99Pair(120));
  assert.equal(regression.verdict.p99Ms, 'fail');
  assert.deepEqual(regression.votes.p99Ms, [true, true]);
  const balanced = compareAttempts(tolerance, (round: number) =>
    p99Pair(round % 2 ? 120 : 90)
  );
  assert.equal(balanced.verdict.p99Ms, 'pass');
  assert.deepEqual(balanced.votes.p99Ms, [false]);
  const transient = compareAttempts(tolerance, (round: number) =>
    p99Pair(round <= 2 ? 120 : 100)
  );
  assert.equal(transient.verdict.p99Ms, 'pass');
  assert.deepEqual(transient.votes.p99Ms, [true, false, false]);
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
        : { p99Ms: 'pass', requestsPerSec: 'pass', cpuUsPerRequest: 'pass' };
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
  for (const status of ['unknown', 'fail', 'inconclusive']) {
    const invalid = structuredClone(report);
    invalid.forEach((entry: { verdict: Record<string, string> }) => {
      if ('matchUs' in entry.verdict) entry.verdict.matchUs = status;
    });
    assert.throws(() => checkReport(invalid));
  }
});

it('rejects unknown CLI modes and components before measuring', () => {
  for (const args of [
    ['--unknown'],
    ['.', '.', 'unknown'],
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

it('rejects component artifacts from different revision pairs', () => {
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
    const current = JSON.parse(
      fs.readFileSync(
        path.join(directory, 'run-match/environment.json'),
        'utf8'
      )
    );
    const wrong = { ...current, base: otherBase };
    fs.writeFileSync(
      path.join(directory, 'run-match/environment.json'),
      JSON.stringify(wrong)
    );
    const rejected = cli(['--check', directory]);
    assert.equal(rejected.status, 1);
    assert.match(rejected.stderr, /Mismatched benchmark environments/);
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
    fs.mkdirSync(path.join(directory, 'dist'));
    const original = JSON.stringify(path.join(root, 'dist/index.js'));
    fs.writeFileSync(
      path.join(directory, 'dist/index.js'),
      `module.exports = require(${original});\n`
    );
    const [parameters] = configuration().match;
    const workload = { name: 'match', parameters };
    const result = runSample(directory, workload);
    assert.ok(result.metrics.matchUs > 0);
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
    const [parameters] = configuration().match;
    const workload = { name: 'match', parameters };
    profilesFor({ base: root, head: root }, workload, directory, 0);
    ['base', 'head'].forEach((side) => {
      const filename = path.join(directory, `match-0-${side}.cpuprofile`);
      const profile = JSON.parse(fs.readFileSync(filename, 'utf8'));
      assert.ok(profile.nodes.length > 0);
      assert.ok(profile.samples.length > 0);
      assert.ok(profile.endTime > profile.startTime);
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
  assert.equal(
    fs.readFileSync(path.join(directory, 'match-0-base.cpuprofile'), 'utf8'),
    'partial profile'
  );
});

it('reports inconclusive components as completed with suite evidence pending', (context) => {
  const { result, directory } = comparisonRun(context, true);
  assert.equal(result.status, 0, result.stderr);
  const summary = fs.readFileSync(path.join(directory, 'summary.md'), 'utf8');
  assert.match(summary, /component completed; suite evidence pending/);
  assert.doesNotMatch(summary, /\*\*passed\*\*/);
  assert.match(summary, /Insufficient evidence for Match/);
});

function comparisonRun(context: TestContext, noise = false) {
  const output = path.join(root, 'coverage');
  fs.mkdirSync(output, { recursive: true });
  const directory = fs.mkdtempSync(path.join(output, 'bench-comparison-'));
  context.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const preload = path.join(directory, 'sample.cjs');
  fs.writeFileSync(preload, comparisonPreload());
  const collectProfiles = String(!noise);
  const testNoise = String(noise);
  const nodeOptions = `--require=${preload}`;
  const env = {
    BENCH_OUTPUT: directory,
    BENCH_PROFILES: collectProfiles,
    BENCH_TEST_NOISE: testNoise,
    NODE_OPTIONS: nodeOptions
  };
  const result = cli([root, root, 'match'], env);
  const run = fs.readdirSync(directory).find((name) => name.startsWith('run-'));
  assert.ok(run, result.stderr);
  const artifacts = path.join(directory, run);
  const comparison = { result, directory: artifacts };
  return comparison;
}

function comparisonPreload() {
  const source = `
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
  const environment = {
    base,
    head,
    node,
    tinybench: '6.2.5',
    profile: 'full',
    http,
    workloads
  };
  return environment;
}

function assertInvalidEnvironments(
  directory: string,
  workloads: { name: string }[],
  environment: object
) {
  const selectedWorkloads: unknown[] = [];
  const emptyWorkloads: unknown[] = [];
  const invalidProfile = ['full'];
  const invalid = [
    { ...environment, base: null, head: null, http: null },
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
  environment: object
) {
  const reports: Record<
    string,
    { workload: { name: string }; verdict: object }[]
  > = {};
  all.forEach((workload) => {
    const { name } = workload;
    const verdict =
      name === 'match'
        ? { matchUs: 'pass' }
        : { p99Ms: 'pass', requestsPerSec: 'pass', cpuUsPerRequest: 'pass' };
    const entry = { workload, verdict };
    reports[name] ??= [];
    const entries = reports[name];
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

function p99Pair(headMs: number) {
  const base = { p99Ms: 100 };
  const head = { p99Ms: headMs };
  const p99Ms = Math.log(headMs / 100);
  const changes = { p99Ms };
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
  const http = require('./index.json');
  const match = require('./match/index.json');
  const dispatch = require('./dispatch/index.json');
  const config = structuredClone({ http, match, dispatch });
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
  const result = await http(root, dispatch, parameters, { maximum: 2 });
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
    server.listen(port, '127.0.0.1');
    await once(server, 'listening');
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve()))
    );
  }
});

it('propagates load-generator child failures', async () => {
  const { runLoadGenerator } = require('../utils/http');
  await assert.rejects(
    runLoadGenerator('http://127.0.0.1:1', 'invalid JSON'),
    /Command failed/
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

const invalidConfigurations = [
  (config: any) => {
    config.match = [];
  },
  (config: any) => {
    config.dispatch = config.dispatch.concat(config.dispatch[0]);
  },
  (config: any) => {
    config.match[0].kind = 'unknown';
  },
  (config: any) => {
    config.match[0].extra = true;
  },
  (config: any) => {
    delete config.dispatch[0].middlewareDepth;
  },
  (config: any) => {
    config.dispatch[0].middlewareDepth = -1;
  },
  (config: any) => {
    config.dispatch[0].middlewareDepth = 0.5;
  },
  (config: any) => {
    config.dispatch[0].middlewareDepth = Number.MAX_SAFE_INTEGER + 1;
  },
  (config: any) => {
    config.http.pullRequest.extra = 1;
  },
  (config: any) => {
    config.extra = [];
  }
];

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
  });
});

it('dispatches the configured route, captures, and middleware chain', async () => {
  const { dispatch } = require('./dispatch/index.ts');
  for (const parameters of configuration().dispatch) {
    const app = new Koa();
    const request = dispatch(app, root, parameters);
    const server = createServer(app.callback());
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    try {
      const response = await fetch(
        `http://127.0.0.1:${address.port}${request.route}`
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
