import assert from 'node:assert/strict';
import path from 'node:path';
import type Router from '../../../src';
import { fixturePaths } from '../constants';

export type MatchParameters = {
  routeCount: number;
  kind: 'static' | 'parameter' | 'wildcard' | 'missing' | 'wrong-method';
};

export async function measure(root: string, parameters: MatchParameters) {
  const { Bench } = await import('tinybench');
  const { router, route, method } = fixture(root, parameters);
  assertMatch(router, route, method, parameters.kind);
  const bench = new Bench({ time: 500, warmupTime: 200, throws: true });
  const batchSize = Math.ceil(1024 / parameters.routeCount);
  bench.add(
    'match',
    () => {
      const start = bench.now();
      for (let index = 0; index < batchSize; index++)
        router.match(route, method);
      const elapsed = bench.now() - start;
      const overriddenDuration = elapsed / batchSize;
      const timing = { overriddenDuration, overriddenIterationCost: elapsed };
      return timing;
    },
    { async: false }
  );
  bench.runSync();
  const result = bench.tasks[0].result;
  assert.equal(result.state, 'completed');
  const { latency } = result;
  const matchUs = latency.p50 * 1000;
  const metrics = { matchUs };
  const measurement = { metrics, latency };
  return measurement;
}

export function fixture(root: string, { routeCount, kind }: MatchParameters) {
  const RouterClass: typeof Router = require(path.join(root, 'dist/index.js'));
  const router = new RouterClass();
  const suffix = routeSuffix(kind);
  Array.from({ length: routeCount }, (_, index) => {
    router.get(`${fixturePaths.routePrefix}${index}${suffix}`, (ctx) => {
      ctx.body = 'matched';
    });
  });
  const value = requestSuffix(kind);
  const route =
    kind === 'missing'
      ? fixturePaths.missing
      : `${fixturePaths.routePrefix}${routeCount - 1}${value}`;
  const method = kind === 'wrong-method' ? 'POST' : 'GET';
  const fixture = { router, route, method };
  return fixture;
}

function routeSuffix(kind: MatchParameters['kind']) {
  const { parameter, wildcard } = fixturePaths;
  if (kind === 'parameter') return parameter;
  if (kind === 'wildcard') return wildcard;
  return '';
}

function requestSuffix(kind: MatchParameters['kind']) {
  const { parameterRequest, wildcardRequest } = fixturePaths;
  if (kind === 'parameter') return parameterRequest;
  if (kind === 'wildcard') return wildcardRequest;
  return '';
}

function assertMatch(
  router: Router,
  route: string,
  method: string,
  kind: MatchParameters['kind']
) {
  const matched = router.match(route, method);
  const missing = kind === 'missing';
  const wrongMethod = kind === 'wrong-method';
  const expectedPath = missing ? 0 : 1;
  const expectedMethod = missing || wrongMethod ? 0 : 1;
  assert.equal(matched.path.length, expectedPath);
  assert.equal(matched.pathAndMethod.length, expectedMethod);
  assert.equal(matched.route, !missing && !wrongMethod);
  const expectedLayer = router.stack.at(-1);
  const pathLayer = missing ? undefined : expectedLayer;
  const methodLayer = missing || wrongMethod ? undefined : expectedLayer;
  assert.equal(matched.path[0], pathLayer);
  assert.equal(matched.pathAndMethod[0], methodLayer);
}
