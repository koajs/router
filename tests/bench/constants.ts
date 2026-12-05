export const metrics: Record<string, string> = {
  matchUs: 'Match (µs)',
  p99Ms: 'p99 from scheduled start (ms)',
  requestsPerSec: 'Requests/s',
  cpuUsPerRequest: 'CPU (µs/request)'
};

export const memoryLabel = 'Peak benchmark worker RSS (MiB)';
export const baselineError =
  'Provide a baseline checkout: npm run bench -- <base> [head] [component]. Use . . for a same-checkout control.';
export const notes = [
  'Both revisions use this harness, its Koa dependency, and the same JSON workloads and HTTP profile. Each router is loaded from its built dist/index.js.',
  'Both comparison orders must exceed the largest observed baseline control difference. Suspected regressions require two confirming votes in at most three attempts.',
  'Calibration requires three quiet controls across six rounds: 1.20× for p99, 1.10× for other metrics. Unstable controls are inconclusive.',
  'Each metric type requires at least one conclusive result across the complete suite; any confirmed regression fails.',
  'p99 includes waiting from the scheduled request start until its body is read. Capacity uses unpaced requests. Match time is the median of per-operation batch averages.',
  'CPU is server-process user + system CPU per completed request, including warmups and server-side harness overhead. The load generator runs in a separate process.',
  'Peak worker RSS includes Node, Koa, the harness, and fixture setup. It is informational.'
];
