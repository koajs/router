import assert from 'node:assert/strict';
import { parentPort, workerData } from 'node:worker_threads';
import Koa from 'koa';
import type { RouterMiddleware } from '../../src';

const { factor, useMiddleware }: { factor: number; useMiddleware: boolean } =
  workerData;
const { Router }: typeof import('../../src') = require(
  process.env.BENCH_ROUTER ?? '../../src'
);

const app = new Koa();
const router = new Router();
const grandchild = new Router();

const ok: RouterMiddleware = (ctx) => {
  ctx.status = 200;
};

const passthrough: RouterMiddleware = (_ctx, next) => next();

for (let i = factor; i > 0; i--) {
  if (useMiddleware) router.use(passthrough);
  router.get(`/${i}/one`, ok);
  router.get(`/${i}/one/two`, ok);
  router.get(`/${i}/one/two/:three`, ok);
  router.get(`/${i}/one/two/:three/:four`, ok);
  router.get(`/${i}/one/two/:three/:four/five`, ok);
  router.get(`/${i}/one/two/:three/:four/five/six`, ok);
}

if (useMiddleware) grandchild.use(passthrough);
grandchild.get('/', ok);
grandchild.get('/:id', (ctx) => {
  ctx.body = ctx.params.id;
});
grandchild.get('/:id/seven', ok);
grandchild.get('/:id/seven', ok);
grandchild.get('/:id/seven/eight', ok);

for (let i = factor; i > 0; i--) {
  const child = new Router();
  if (useMiddleware) child.use(passthrough);
  child.get(`/:${''.padStart(i, 'a')}`, ok);
  child.use('/grandchild', grandchild.routes(), grandchild.allowedMethods());
  router.use(`/${i}/child`, child.routes(), child.allowedMethods());
}

function startServer() {
  app.use(router.routes());
  const server = app.listen(0, '127.0.0.1', () => {
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    parentPort?.postMessage(address.port);
  });
}

startServer();
