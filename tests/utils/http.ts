import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { createServer, type Server, type ServerResponse } from 'node:http';
import path from 'node:path';
import { json } from 'node:stream/consumers';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import Koa from 'koa';
import type { Bench as Benchmark } from 'tinybench';
import profiles from '../bench/index.json';
import { loopbackHost, loopbackOrigin } from '../bench/constants';

export type HttpSettings = typeof profiles.full;
export type Request = { route: string; body: string };
export type Endpoint<Parameters> = (
  app: Koa,
  root: string,
  parameters: Parameters
) => Request;
type Window = { start: number; end: number; scheduled: number };

const inCI =
  process.env.GITHUB_ACTIONS === 'true' ||
  process.env.GITHUB_EVENT_NAME === 'pull_request';
export const settings = inCI ? profiles.pullRequest : profiles.full;
export const project = path.resolve(__dirname, '../../tsconfig.bench.json');
export const registration = require.resolve('ts-node/register');
const execute = promisify(execFile);

function main() {
  runClient()
    .then((result) => {
      process.stdout.write(JSON.stringify(result));
    })
    .catch((error) => {
      console.error(error);
      process.exitCode = 1;
    });
}

export async function http<Parameters>(
  root: string,
  endpoint: Endpoint<Parameters>,
  parameters: Parameters,
  options: { maximum?: number; profile?: HttpSettings } = {}
) {
  const { maximum, profile = settings } = options;
  const app = new Koa();
  const request = endpoint(app, root, parameters);
  const server = createServer({ keepAliveTimeout: 0 }, app.callback());
  try {
    server.listen(0, loopbackHost);
    await once(server, 'listening');
    const measurement = await measureResources(
      server,
      request,
      maximum,
      profile
    );
    return measurement;
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => {
      server.close((error) =>
        error && server.listening ? reject(error) : resolve()
      );
    });
  }
}

export function cpuMetrics(
  { user: userUs, system: systemUs }: NodeJS.CpuUsage,
  requests: number
) {
  const validRequests = Number.isSafeInteger(requests) && requests > 0;
  const validUser = Number.isFinite(userUs) && userUs >= 0;
  const validSystem = Number.isFinite(systemUs) && systemUs >= 0;
  assert.ok(validRequests, 'Expected a positive safe-integer request count');
  assert.ok(validUser, 'Expected finite non-negative user CPU');
  assert.ok(validSystem, 'Expected finite non-negative system CPU');
  const cpuUsPerRequest = (userUs + systemUs) / requests;
  assert.ok(
    Number.isFinite(cpuUsPerRequest),
    'Expected finite CPU per request'
  );
  const resources = { requests, userUs, systemUs, cpuUsPerRequest };
  return resources;
}

export async function runLoadGenerator(
  origin: string,
  input: string,
  timeout = loadTimeout(settings)
) {
  const args = ['--require', registration, __filename, origin];
  const env = { ...process.env, TS_NODE_PROJECT: project };
  const maxBuffer = 16 * 1024 * 1024;
  const execution = execute(process.execPath, args, {
    timeout,
    maxBuffer,
    env
  });
  assert.ok(execution.child.stdin);
  const writeInput = pipeline([input], execution.child.stdin);
  const [child, stdin] = await Promise.allSettled([execution, writeInput]);
  if (child.status === 'rejected') throw child.reason;
  if (stdin.status === 'rejected') throw stdin.reason;
  const result = JSON.parse(child.value.stdout) as Awaited<
    ReturnType<typeof phases>
  >;
  return result;
}

export function loadTimeout(profile: HttpSettings, maximum = Infinity) {
  const warmup = Math.min(profile.warmupRequests, maximum);
  const latency = Math.min(profile.latencyRequests, maximum);
  const capacity = Math.min(profile.capacityRequests, maximum);
  const requests = warmup * 2 + latency + capacity;
  const budgetMs = (requests * 1000) / profile.requestsPerSecond;
  const timeout = Math.ceil(budgetMs) + 120_000;
  const maximumTimeout = 2_147_483_647 - 60_000;
  const supported =
    Number.isSafeInteger(timeout) && timeout > 0 && timeout <= maximumTimeout;
  assert.ok(supported, 'HTTP profile exceeds supported worker timeout');
  return timeout;
}

async function measureResources(
  server: Server,
  request: Request,
  maximum: number | undefined,
  profile: HttpSettings
) {
  const completed = trackRequests(server);
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const origin = `${loopbackOrigin}:${address.port}`;
  const input = JSON.stringify({ ...request, maximum, profile });
  const timeout = loadTimeout(profile, maximum);
  const startUsage = process.cpuUsage();
  const result = await runLoadGenerator(origin, input, timeout);
  const requests = await completed();
  const usage = process.cpuUsage(startUsage);
  const resources = cpuMetrics(usage, requests);
  const { cpuUsPerRequest } = resources;
  const metrics = { ...result.metrics, cpuUsPerRequest };
  const peakRssMiB = process.resourceUsage().maxRSS / 1024;
  const measurement = { ...result, metrics, resources, peakRssMiB };
  return measurement;
}

function trackRequests(server: Server) {
  let requests = 0;
  const pending = new Set<ServerResponse>();
  server.on('request', (_request, response) => {
    pending.add(response);
    response.once('finish', () => {
      requests++;
      pending.delete(response);
    });
  });
  return async () => {
    for (const response of pending) await once(response, 'finish');
    return requests;
  };
}

async function runClient() {
  const request = (await json(process.stdin)) as Request & {
    profile: HttpSettings;
    maximum?: number;
  };
  const url = process.argv[2] + request.route;
  const send = async () => {
    const response = await fetch(url, { redirect: 'error' });
    assert.equal(response.status, 200);
    assert.equal(await response.text(), request.body);
  };
  const measurement = phases(send, request.profile, request.maximum);
  return measurement;
}

async function phases(
  send: () => Promise<void>,
  profile: HttpSettings,
  maximum = Infinity
) {
  const { Bench } = await import('tinybench');
  const warmupRequests = Math.min(profile.warmupRequests, maximum);
  const latencyRequests = Math.min(profile.latencyRequests, maximum);
  const capacityRequests = Math.min(profile.capacityRequests, maximum);
  const { connections: threshold, requestsPerSecond: rate } = profile;
  const pacedOptions = { rate, threshold };
  const capacityOptions = { rate: 0, threshold };
  await measure(Bench, warmupRequests, pacedOptions, send);
  const paced = await measure(Bench, latencyRequests, pacedOptions, send);
  await measure(Bench, warmupRequests, capacityOptions, send);
  const capacity = await measure(
    Bench,
    capacityRequests,
    capacityOptions,
    send
  );
  const { p99: p99Ms } = paced.latency;
  const requestsPerSec = (capacity.count * 1000) / capacity.elapsedMs;
  const metrics = { p99Ms, requestsPerSec };
  const measurement = { metrics, paced, capacity };
  return measurement;
}

async function measure(
  Bench: typeof Benchmark,
  count: number,
  { rate, threshold }: { rate: number; threshold: number },
  send: () => Promise<void>
) {
  const bench = new Bench({
    concurrency: 'task',
    threshold,
    time: 0,
    iterations: count,
    warmup: false,
    throws: true
  });
  const window = { start: 0, end: 0, scheduled: 0 };
  const request = scheduledRequest.bind(undefined, send, rate, window);
  bench.add('request', request, {
    async: true,
    beforeAll() {
      window.start = performance.now();
    }
  });
  await bench.run();
  const result = bench.tasks[0].result;
  assert.equal(result.state, 'completed');
  const { latency } = result;
  assert.equal(latency.samplesCount, count);
  const elapsedMs = window.end - window.start;
  const measurement = { latency, count, elapsedMs };
  return measurement;
}

async function scheduledRequest(
  send: () => Promise<void>,
  rate: number,
  window: Window
) {
  const due = rate
    ? window.start + (window.scheduled * 1000) / rate
    : performance.now();
  if (rate) window.scheduled++;
  const wait = Math.ceil(due - performance.now());
  if (wait > 0) await delay(wait);
  await send();
  window.end = performance.now();
  const overriddenDuration = Math.max(0, window.end - due);
  const timing = { overriddenDuration };
  return timing;
}

if (require.main === module) main();
