// Exercise the Koa routes in separate processes with one approved fixture.
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import Koa from 'koa';
import request from 'supertest';

// Load the TypeScript router with the same ts-node hook as the recipe tests.
const require = createRequire(import.meta.url);
const { createReportRouter } = require('./report-status.ts');
const action = process.argv[2];
if (action !== 'start' && action !== 'read')
  throw new Error('Use start or read');

const { requestJobChecked, readJobStatusChecked, readJobResult } =
  await import('./forecast-worker/first-job/client.mjs');
const input = await readFile(
  new URL('forecast-worker/sample.json', import.meta.url)
);

// The public name selects a known report. Its queue key and input stay
// on the server. Never start a replacement job after an uncertain reply.
function lookup(operation) {
  return async (id) => {
    if (id !== 'stock') return;
    const reply = await operation('stock-v1', input);
    if (!reply.ok) return { status: 'unavailable' };
    if (reply.receipt.status === 'pending') return { status: 'pending' };
    const result = await readJobResult(reply.receipt);
    if (!result.ok) return { status: 'unavailable' };
    return { status: 'succeeded', result: result.value };
  };
}

const router = createReportRouter({
  // Every POST uses the same SQLite key and checks the original input.
  startOrGet: lookup(requestJobChecked),
  read: lookup(readJobStatusChecked)
});
const app = new Koa();
app.use(router.routes()).use(router.allowedMethods());
const api = request(app.callback());
const response =
  action === 'start'
    ? await api.post('/reports/stock/start')
    : await api.get('/reports/stock');
console.log(response.status, response.headers.location ?? '', response.body);
if (response.status >= 400) process.exitCode = 1;
