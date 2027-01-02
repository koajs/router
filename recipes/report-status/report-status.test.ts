import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import Koa from 'koa';
import request from 'supertest';
import { createReportRouter } from './report-status';

function client(
  store: Parameters<typeof createReportRouter>[0],
  userId?: string
) {
  const app = new Koa();
  const router = createReportRouter(store).prefix('/api');
  if (userId) {
    app.use(async (ctx, next) => {
      ctx.state.user = { id: userId };
      await next();
    });
  }
  app.use(router.routes()).use(router.allowedMethods());
  return request(app.callback());
}

describe('Report status', () => {
  it('uses a named, prefixed route and only starts work on POST', async () => {
    const calls: string[] = [];
    const api = client({
      async startOrGet(id) {
        calls.push('start ' + id);
        return { status: 'pending' };
      },
      async read(id) {
        calls.push('read ' + id);
        return { status: 'succeeded', result: 42 };
      }
    });

    const response = await api
      .post('/api/reports/week%201/start')
      .expect(202, { status: 'pending' })
      .expect('Location', '/api/reports/week%201');

    await api
      .get(response.headers.location)
      .expect('Cache-Control', 'no-store')
      .expect(200, { status: 'succeeded', result: 42 });
    assert.deepEqual(calls, ['start week 1', 'read week 1']);
  });

  it(
    'reuses a report across overlapping requests and retries',
    { timeout: 10000 },
    async () => {
      // Two app instances share one store. Hold the first reply until the
      // second POST has reached the store as well.
      let release!: () => void;
      const bothStarted = new Promise<void>((resolve) => {
        release = resolve;
      });
      let attempts = 0;
      const queued: string[] = [];
      const store: Parameters<typeof createReportRouter>[0] = {
        async startOrGet(id, userId) {
          if (!userId) return;
          const key = JSON.stringify([userId, id]);
          // This synchronous operation stands in for a unique database insert.
          if (!queued.includes(key)) queued.push(key);
          attempts++;
          if (attempts === 2) release();
          await bothStarted;
          return { status: 'pending' };
        },
        read: async () => undefined
      };
      const start = (user: string) =>
        client(store, user)
          .post('/api/reports/stock/start')
          .expect('Location', '/api/reports/stock')
          .expect(202, { status: 'pending' });

      await Promise.all([start('alice'), start('alice')]);
      await start('alice'); // The first reply went missing.
      assert.equal(attempts, 3);
      assert.deepEqual(queued, [JSON.stringify(['alice', 'stock'])]);
      await start('bob');
      assert.equal(queued.length, 2);
    }
  );

  it('checks the signed-in user on both routes', async () => {
    const lookup = async (id: string, userId?: string) =>
      id === 'stock' && userId === 'owner'
        ? ({ status: 'pending' } as const)
        : undefined;
    const store = { startOrGet: lookup, read: lookup };
    const owner = client(store, 'owner');
    const other = client(store, 'other');
    const { headers } = await owner
      .post('/api/reports/stock/start')
      .expect(202);
    await owner.get(headers.location).expect(200, { status: 'pending' });
    await other.get(headers.location).expect(404);
    await other.post('/api/reports/stock/start').expect(404);
    await client(store).get(headers.location).expect(404);
  });

  it('never reports an uncertain save as accepted', async () => {
    const api = client({
      startOrGet: async () => ({ status: 'unavailable' }),
      read: async () => undefined
    });
    const response = await api.post('/api/reports/a/start').expect(503);
    assert.equal(response.headers.location, undefined);
    await api.get('/api/reports/a').expect(404);
  });

  it('returns a small report immediately', async () => {
    const api = client({
      startOrGet: async () => ({ status: 'succeeded', result: 3 }),
      read: async () => undefined
    });
    await api
      .post('/api/reports/a/start')
      .expect(200, { status: 'succeeded', result: 3 });
  });
});
