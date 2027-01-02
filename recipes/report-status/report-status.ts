import Router from '../router-module-loader';

type Report =
  | { status: 'pending' }
  | { status: 'succeeded'; result: unknown }
  | { status: 'unavailable' };

type ReportState = { user?: { id: string } };
type Lookup = (
  id: string,
  userId: string | undefined
) => Promise<Report | undefined>;

/**
 * The store checks access on both operations. Return undefined for an
 * unknown or private report. Only return pending after confirming the save.
 *
 * The router calls startOrGet on every POST, including retries. The store
 * must atomically create or reuse one request per user and report ID.
 */
export function createReportRouter(store: {
  startOrGet: Lookup;
  read: Lookup;
}) {
  const router = new Router<ReportState>();

  router.get('reportStatus', '/reports/:id', async (ctx) => {
    ctx.set('Cache-Control', 'no-store');
    const report = await store.read(ctx.params.id, ctx.state.user?.id);
    if (!report) return;

    ctx.status = report.status === 'unavailable' ? 503 : 200;
    ctx.body = report;
  });

  router.post('/reports/:id/start', async (ctx) => {
    ctx.set('Cache-Control', 'no-store');
    const report = await store.startOrGet(ctx.params.id, ctx.state.user?.id);
    if (!report) return;

    if (report.status === 'pending') {
      // Reverse routing preserves the router prefix and encodes the ID.
      const location = router.url('reportStatus', { id: ctx.params.id });
      if (location instanceof Error) throw location;
      ctx.set('Location', location);
      ctx.status = 202;
    } else {
      ctx.status = report.status === 'unavailable' ? 503 : 200;
    }
    ctx.body = report;
  });

  return router;
}
