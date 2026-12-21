import assert from 'node:assert/strict';
import { log, table } from 'node:console';
import { once } from 'node:events';
import { writeFileSync } from 'node:fs';
import { Worker } from 'node:worker_threads';
import type { Bench, Task } from 'tinybench';
import Router from '../../src';
import config from './index.json';

const deep = '/very/deeply/nested/route/hello/there';
const getCases = [
  ['short static', '/user'],
  ['static with same radix', '/user/comments'],
  [
    'dynamic route',
    '/user/lookup/username/john',
    '/user/lookup/username/:username'
  ],
  ['mixed static dynamic', '/event/abcd1234/comments', '/event/:id/comments'],
  ['long static', deep],
  ['wildcard', '/static/index.html', '/static{/*path}']
] as const;
const matchCases = [
  ...getCases,
  ['POST method', '/event/abcd1234/comment', '/event/:id/comment', 'POST']
] as const;

async function main() {
  const [, , mode = '10', middleware = 'false'] = process.argv;
  if (mode === 'match') {
    await benchmarkMatches();
    return;
  }
  if (mode === 'all') {
    for (const enabled of config.middleware) await runFactors(enabled);
    return;
  }

  const validFlag = middleware === 'true' || middleware === 'false';
  assert.ok(validFlag, 'Expected true or false for middleware');
  const rate = await benchmarkHttp(Number(mode), middleware === 'true');
  log(rate.toFixed(2));
}

async function runFactors(useMiddleware: boolean) {
  log(`Middleware: ${useMiddleware}`);
  for (const factor of config.factors) {
    const rate = await benchmarkHttp(factor, useMiddleware);
    log(`factor=${factor} ${rate.toFixed(2)} requests/sec`);
  }
}

async function benchmarkHttp(factor: number, useMiddleware: boolean) {
  const validFactor = Number.isSafeInteger(factor) && factor > 0;
  assert.ok(validFactor, 'Expected a positive integer factor');
  const workerData = { factor, useMiddleware };
  const server = new Worker(require.resolve('./server'), { workerData });
  try {
    const [port] = await once(server, 'message');
    const url = `http://127.0.0.1:${port}/${factor}/child/grandchild/%40`;
    const rate = await measure(url);
    return rate;
  } finally {
    await server.terminate();
  }
}

async function measure(url: string) {
  const { Bench } = await import('tinybench');
  const { connections: threshold, ...timing } = config.http;
  const bench = new Bench({
    ...timing,
    concurrency: 'task',
    threshold,
    iterations: 0,
    warmupIterations: 0,
    throws: true
  });

  const send = async () => {
    const response = await fetch(url, { redirect: 'error' });
    assert.equal(response.status, 200);
    assert.equal(await response.text(), '@');
  };
  const rate = await requestsPerSecond(bench, send);
  return rate;
}

// Concurrent request latencies overlap. Count completions over wall time.
async function requestsPerSecond(
  bench: Bench,
  send: () => Promise<void>
): Promise<number> {
  let start = 0;
  let elapsed = 0;
  bench.add('GET nested route', send, {
    beforeAll() {
      start = bench.now();
    },
    afterAll() {
      elapsed = bench.now() - start;
    }
  });
  const [task] = await bench.run();
  assert.equal(task.result.state, 'completed');
  const rate = (task.runs * 1000) / elapsed;
  assert.ok(Number.isFinite(rate) && rate > 0, 'Invalid HTTP throughput');
  return rate;
}

async function benchmarkMatches() {
  const { Bench } = await import('tinybench');
  const bench = new Bench({ ...config.match, throws: true });
  const router = matchRouter();
  for (const [name, path, pattern = path, method = 'GET'] of matchCases) {
    const match = () => router.match(path, method);
    const result = match();
    assert.equal(result.route, true, path);
    assert.equal(result.pathAndMethod.length, 1, path);
    assert.equal(result.pathAndMethod[0].path, pattern);
    bench.add(name, match);
  }
  bench.add('all together (6 matches)', () => {
    for (const [, path] of getCases) router.match(path, 'GET');
  });
  report(bench.runSync());
}

function matchRouter() {
  const router = new Router();
  router
    .get('/user', noop)
    .get('/user/comments', noop)
    .get('/user/avatar', noop)
    .get('/user/lookup/username/:username', noop)
    .get('/user/lookup/email/:address', noop)
    .get('/event/:id', noop)
    .get('/event/:id/comments', noop)
    .post('/event/:id/comment', noop)
    .put('/event/:id', noop)
    .delete('/event/:id', noop)
    .get('/map/:location/events', noop)
    .get('/status', noop)
    .get(deep, noop)
    .get('/static{/*path}', noop);
  return router;
}

function report(tasks: Task[]) {
  const rates: Record<string, number> = {};
  for (const { name, result } of tasks) {
    assert.equal(result.state, 'completed');
    const rate = Math.round(1000 / result.period);
    assert.ok(Number.isFinite(rate) && rate > 0, name);
    rates[name] = rate;
  }
  const rows = Object.entries(rates).map(([name, rate]) => ({
    name,
    'ops/sec': rate
  }));
  table(rows);
  writeFileSync('bench-result.txt', JSON.stringify(rates, null, 2));
}

function noop() {}

void main();
