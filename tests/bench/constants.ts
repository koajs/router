const parentPath = '/parent';
const childPath = '/child';
const nestedPath = `${parentPath}${childPath}`;
const parameterValue = 'hello';
const wildcardValue = 'hello/world';
const parameterRequest = `/${parameterValue}`;
const wildcardRequest = `/${wildcardValue}`;

export const loopbackHost = '127.0.0.1';
export const loopbackOrigin = `http://${loopbackHost}`;
export const failedRequestOrigin = `${loopbackOrigin}:1`;
export const fixturePaths = {
  routePrefix: '/route-',
  missing: '/missing',
  parameter: '/:value',
  wildcard: '/*value',
  parent: parentPath,
  child: childPath,
  nested: nestedPath,
  parameterRequest,
  wildcardRequest
};
export const fixtureValues = {
  parameter: parameterValue,
  wildcard: wildcardValue
};

export const metrics: Record<string, string> = {
  matchUs: 'Match (µs)',
  p99Ms: 'p99 from scheduled start (ms)',
  requestsPerSec: 'Requests/s',
  cpuUsPerRequest: 'CPU (µs/request)'
};

export const memoryLabel = 'Peak benchmark worker RSS (MiB)';
export const baselineError =
  'Provide a baseline checkout: npm run bench -- <base> [head] [component] [index]. Use . . for a same-checkout control.';
export const notes = [
  'Both revisions use this harness, its Koa dependency, and the same JSON workloads and HTTP profile. Each router is loaded from its built dist/index.js.',
  'Both comparison orders must exceed the largest observed baseline control difference. Suspected regressions require two confirming votes in at most three attempts.',
  'Enforced metrics require all six controls to be within 1.10×. Unstable controls are inconclusive.',
  'Matching time, capacity, and CPU require conclusive results for every configured workload across the complete suite; any inconclusive result or confirmed regression in these metrics fails the suite check.',
  'HTTP p99 is informational. It includes waiting from the scheduled request start until its body is read. Capacity uses unpaced requests. Match time is the median of per-operation batch averages.',
  'CPU is server-process user + system CPU per completed request, including warmups and server-side harness overhead. The load generator runs in a separate process.',
  'Peak worker RSS includes Node, Koa, the harness, and fixture setup. It is informational.'
];
