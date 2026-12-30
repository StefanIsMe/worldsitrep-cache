import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { checkFeedHealth } from '../scripts/check-feed-health.mjs';

// Mock site + raw hosts on one ephemeral server; env overrides point the probe at it.
function startMock(routes) {
  const server = createServer((req, res) => {
    const route = routes[req.url];
    if (!route) { res.writeHead(404); res.end('{}'); return; }
    res.writeHead(route.status, { 'content-type': 'application/json', ...(route.headers || {}) });
    res.end(typeof route.body === 'string' ? route.body : JSON.stringify(route.body));
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

const FRESH = new Date(Date.now() - 30 * 60000).toISOString();
const OLD = new Date(Date.now() - 30 * 3600000).toISOString();

async function probeWith(routes) {
  const server = await startMock(routes);
  const base = `http://127.0.0.1:${server.address().port}`;
  process.env.WSR_SITE_BASE = base;
  process.env.WSR_CACHE_RAW_BASE = base;
  process.env.WSR_FLIGHT_DATA_URL = base + '/flight-data/latest.json';
  try {
    return await checkFeedHealth();
  } finally {
    server.close();
    delete process.env.WSR_SITE_BASE;
    delete process.env.WSR_CACHE_RAW_BASE;
    delete process.env.WSR_FLIGHT_DATA_URL;
  }
}

const LIVE_OK = {
  '/api/commercial-live?lamin=45&lomin=-10&lamax=50&lomax=5': { status: 200, body: { time: 1798000000, states: [[1], [2]] } },
  '/api/commercial-live': { status: 200, body: { time: 1798000000, states: [[1]] } },
  '/api/military-live': { status: 200, body: { aircraft: [{ id: 'a' }] } },
  '/api/maritime-live': { status: 200, body: { count: 1, vessels: [{ mmsi: '1' }] } },
  '/api/adsbdb?hex=ae01c3': { status: 200, body: { status: 'ok', aircraft: { icao_type: 'R135' } } },
  '/api/aircraft/ae01c3': { status: 200, body: { ac: [{ hex: 'ae01c3' }] } },
  '/api/trace/abcac9': { status: 200, body: { trace: [[1, 2]] } },
  '/flight-data/latest.json': { status: 200, body: { collectedAt: FRESH, count: 1, aircraft: [{ id: 'a' }] } },
  '/commercial-data/latest.json': { status: 200, body: { time: Math.floor(Date.now() / 1000), states: [[1]] } },
  '/maritime-data/latest.json': { status: 200, body: { collectedAt: FRESH, count: 1, vessels: [{ mmsi: '1' }] } },
};

// 1. Everything healthy -> all ok.
{
  const report = await probeWith(LIVE_OK);
  assert.equal(report.results.length, 10);
  assert.deepEqual(report.results.filter((r) => r.status !== 'ok'), []);
}

// 2. Fallback headers + stale snapshots -> degraded, not fail.
{
  const report = await probeWith({
    ...LIVE_OK,
    '/api/military-live': { status: 200, headers: { 'x-wsr-cache': 'SNAPSHOT-fallback' }, body: { aircraft: [{ id: 'a' }] } },
    '/flight-data/latest.json': { status: 200, body: { collectedAt: new Date(Date.now() - 13 * 3600000).toISOString(), count: 1, aircraft: [{ id: 'a' }] } },
    '/commercial-data/latest.json': { status: 200, body: { time: Math.floor(Date.now() / 1000) - 4 * 3600, states: [[1]] } },
  });
  const byKey = Object.fromEntries(report.results.map((r) => [r.key, r.status]));
  assert.equal(byKey['api-military-live'], 'degraded');
  assert.equal(byKey['snap-flight-data'], 'degraded');
  assert.equal(byKey['snap-commercial'], 'degraded');
  assert.equal(byKey['api-maritime-live'], 'ok');
}

// 3. Errors + ancient snapshots -> fail.
{
  const report = await probeWith({
    ...LIVE_OK,
    '/api/military-live': { status: 429, body: { error: 'Upstream returned HTTP 429' } },
    '/api/trace/abcac9': null, // all probe hexes 404 -> degraded, proxy itself fine
    '/flight-data/latest.json': { status: 200, body: { collectedAt: OLD, count: 1, aircraft: [{ id: 'a' }] } },
  });
  const byKey = Object.fromEntries(report.results.map((r) => [r.key, r.status]));
  assert.equal(byKey['api-military-live'], 'fail');
  assert.equal(byKey['snap-flight-data'], 'fail');
  assert.equal(byKey['api-trace'], 'degraded');
}

// 4. Trace falls through to the next hex; a 500 anywhere hard-fails.
{
  const report = await probeWith({
    ...LIVE_OK,
    '/api/trace/abcac9': { status: 500, body: { error: 'x' } },
  });
  const byKey = Object.fromEntries(report.results.map((r) => [r.key, r.status]));
  assert.equal(byKey['api-trace'], 'fail');
  const fallthrough = await probeWith({
    ...LIVE_OK,
    '/api/trace/abcac9': null,
    '/api/trace/ae01c3': { status: 200, body: { trace: [[9]] } },
  });
  assert.equal(Object.fromEntries(fallthrough.results.map((r) => [r.key, r.status]))['api-trace'], 'ok');
}

console.log('feed-health probe tests passed');
