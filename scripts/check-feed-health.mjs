#!/usr/bin/env node
// Feed-health probe for the auto-fix workflow (and local runs).
// Checks every live site API for HTTP 200 + valid shape, and every traffic
// snapshot for freshness. A check is:
//   ok       — live and healthy
//   degraded — serving, but on a fallback/stale leg (proxy on its GitHub
//              snapshot, snapshot older than the ok threshold). By design the
//              site keeps working; the auto-fix workflow tracks it visibly.
//   fail     — erroring or missing; needs attention.
// The freshness watchdog heals cache-owned snapshots; this script only reports
// (plus $GITHUB_OUTPUT for the issue manager). Usage:
//   node scripts/check-feed-health.mjs [--report=path] [--strict] [--from=path]
// Env overrides (tests): WSR_SITE_BASE, WSR_CACHE_RAW_BASE, WSR_FLIGHT_DATA_URL.
import { appendFile, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Read lazily (not at import) so tests can repoint each case via env.
export function baseUrls() {
  return {
    site: process.env.WSR_SITE_BASE || 'https://worldsitrep.com',
    raw: process.env.WSR_CACHE_RAW_BASE || 'https://raw.githubusercontent.com/StefanIsMe/worldsitrep-cache/main',
    flightData: process.env.WSR_FLIGHT_DATA_URL || 'https://raw.githubusercontent.com/StefanIsMe/worldsitrep-flight-data/main/flight-data/latest.json',
  };
}

// Flight-data GitHub schedules fire only every few hours, so the ok window is
// generous; beyond 24h something is genuinely wrong (collector or upstream).
export const FLIGHT_OK_MIN = 12 * 60;
export const FLIGHT_FAIL_MIN = 24 * 60;
// Traffic snapshots collect ~2x/hour via the freshness watchdog.
export const TRAFFIC_OK_MIN = 3 * 60;
export const TRAFFIC_FAIL_MIN = 6 * 60;

const LIVE_TIMEOUT_MS = 20_000;
const COMMERCIAL_TIMEOUT_MS = 45_000; // 12s upstream cap + snapshot fallback leg

function arg(name) {
  const prefix = '--' + name + '=';
  const hit = process.argv.find((v) => v.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : null;
}
const flag = (name) => process.argv.includes('--' + name);

function snapshotTimeMin(payload) {
  let t = Date.parse(payload?.collectedAt);
  if (!Number.isFinite(t) && typeof payload?.time === 'number') {
    t = payload.time > 1e12 ? payload.time : payload.time * 1000;
  }
  return Number.isFinite(t) ? (Date.now() - t) / 60000 : null;
}

async function fetchJson(url, timeoutMs) {
  const res = await fetch(url, {
    signal: AbortSignal.timeout(timeoutMs),
    headers: { accept: 'application/json', 'user-agent': 'WSR-feed-health/1.0 (+https://worldsitrep.com)' },
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* shape check below reports it */ }
  return { status: res.status, headers: res.headers, json, textLen: text.length };
}

function degradedCache(headers) {
  const c = String(headers.get('x-wsr-cache') || '');
  return /SNAPSHOT-fallback|STALE/i.test(c) ? c : null;
}

export async function checkFeedHealth() {
  const { site: SITE_BASE, raw: CACHE_RAW_BASE, flightData: FLIGHT_DATA_URL } = baseUrls();
  const results = [];
  const push = (key, name, status, detail, ms) => results.push({ key, name, status, detail, ms });

  // --- live site APIs ---
  const live = [
    {
      key: 'api-commercial-live', name: 'Commercial live API (bbox)',
      url: `${SITE_BASE}/api/commercial-live?lamin=45&lomin=-10&lamax=50&lomax=5`, timeout: COMMERCIAL_TIMEOUT_MS,
      shape: (j) => Number.isFinite(j?.time) && Array.isArray(j?.states),
      describe: (j) => `${j.states.length} states`,
    },
    {
      key: 'api-commercial-live-global', name: 'Commercial live API (global)',
      url: `${SITE_BASE}/api/commercial-live`, timeout: COMMERCIAL_TIMEOUT_MS,
      shape: (j) => Number.isFinite(j?.time) && Array.isArray(j?.states),
      describe: (j) => `${j.states.length} states`,
    },
    {
      key: 'api-military-live', name: 'Military live API',
      url: `${SITE_BASE}/api/military-live`, timeout: LIVE_TIMEOUT_MS,
      shape: (j) => Array.isArray(j?.aircraft) || Array.isArray(j?.ac),
      describe: (j) => `${(j.aircraft || j.ac).length} aircraft`,
    },
    {
      key: 'api-maritime-live', name: 'Maritime live API',
      url: `${SITE_BASE}/api/maritime-live`, timeout: LIVE_TIMEOUT_MS,
      shape: (j) => Array.isArray(j?.vessels) && Number.isFinite(j?.count),
      describe: (j) => `${j.count} vessels`,
    },
    {
      key: 'api-adsbdb', name: 'Registry API (adsbdb)',
      url: `${SITE_BASE}/api/adsbdb?hex=ae01c3`, timeout: LIVE_TIMEOUT_MS,
      shape: (j) => j?.status === 'ok' && j?.aircraft && typeof j.aircraft === 'object',
      describe: (j) => `${j.aircraft?.icao_type || '?'} ${j.aircraft?.registration || ''}`.trim(),
    },
    {
      key: 'api-aircraft', name: 'Aircraft API',
      url: `${SITE_BASE}/api/aircraft/ae01c3`, timeout: LIVE_TIMEOUT_MS,
      shape: (j) => Array.isArray(j?.ac),
      describe: (j) => `${j.ac.length} records`,
    },
    {
      key: 'api-trace', name: 'Trace API',
      urls: ['abcac9', 'ae01c3', '44d0d8'].map((h) => `${SITE_BASE}/api/trace/${h}`),
      timeout: LIVE_TIMEOUT_MS,
      shape: (j) => Array.isArray(j?.trace),
      describe: (j) => `${j.trace.length} points`,
    },
  ];
  for (const c of live) {
    const t0 = Date.now();
    // Multi-URL checks (trace): per-aircraft data comes and goes, so the
    // first hex with a real trace wins. All-404 means the proxy works but no
    // probe hex has a trace right now — degraded, not broken.
    const urls = c.urls || [c.url];
    try {
      let saw404 = 0;
      let done = false;
      for (const url of urls) {
        const r = await fetchJson(url, c.timeout);
        const ms = Date.now() - t0;
        if (r.status === 404 && urls.length > 1) { saw404++; continue; }
        if (r.status !== 200) { push(c.key, c.name, 'fail', `HTTP ${r.status}`, ms); done = true; break; }
        if (!r.json || !c.shape(r.json)) { push(c.key, c.name, 'fail', `unexpected shape (len ${r.textLen})`, ms); done = true; break; }
        const dc = degradedCache(r.headers);
        if (dc) push(c.key, c.name, 'degraded', `${c.describe(r.json)} via ${dc} (upstream down, snapshot serving)`, ms);
        else push(c.key, c.name, 'ok', c.describe(r.json), ms);
        done = true;
        break;
      }
      if (!done) push(c.key, c.name, 'degraded', `no trace for ${saw404} probe hexes (proxy reachable, data absent)`, Date.now() - t0);
    } catch (e) {
      push(c.key, c.name, 'fail', String(e?.message || e).slice(0, 120), Date.now() - t0);
    }
  }

  // --- traffic snapshots ---
  const snaps = [
    { key: 'snap-flight-data', name: 'Military flight snapshot', url: FLIGHT_DATA_URL, okMin: FLIGHT_OK_MIN, failMin: FLIGHT_FAIL_MIN, shape: (j) => Array.isArray(j?.aircraft), describe: (j) => `${j.count ?? j.aircraft.length} aircraft` },
    { key: 'snap-commercial', name: 'Commercial snapshot', url: `${CACHE_RAW_BASE}/commercial-data/latest.json`, okMin: TRAFFIC_OK_MIN, failMin: TRAFFIC_FAIL_MIN, shape: (j) => Array.isArray(j?.states), describe: (j) => `${j.states.length} states` },
    { key: 'snap-maritime', name: 'Maritime snapshot', url: `${CACHE_RAW_BASE}/maritime-data/latest.json`, okMin: TRAFFIC_OK_MIN, failMin: TRAFFIC_FAIL_MIN, shape: (j) => Array.isArray(j?.vessels), describe: (j) => `${j.count ?? j.vessels.length} vessels` },
  ];
  for (const c of snaps) {
    const t0 = Date.now();
    try {
      const r = await fetchJson(c.url, LIVE_TIMEOUT_MS);
      const ms = Date.now() - t0;
      if (r.status !== 200) { push(c.key, c.name, 'fail', `HTTP ${r.status}`, ms); continue; }
      if (!r.json || !c.shape(r.json)) { push(c.key, c.name, 'fail', `unexpected shape (len ${r.textLen})`, ms); continue; }
      const ageMin = snapshotTimeMin(r.json);
      if (ageMin == null) { push(c.key, c.name, 'fail', 'no parseable timestamp', ms); continue; }
      const detail = `${c.describe(r.json)}, ${ageMin < 90 ? Math.round(ageMin) + 'm' : (ageMin / 60).toFixed(1) + 'h'} old`;
      if (ageMin > c.failMin) push(c.key, c.name, 'fail', detail, ms);
      else if (ageMin > c.okMin) push(c.key, c.name, 'degraded', detail, ms);
      else push(c.key, c.name, 'ok', detail, ms);
    } catch (e) {
      push(c.key, c.name, 'fail', String(e?.message || e).slice(0, 120), Date.now() - t0);
    }
  }

  return { checkedAt: new Date().toISOString(), results };
}

export function summarize(report) {
  const failing = report.results.filter((r) => r.status === 'fail').map((r) => r.key);
  const degraded = report.results.filter((r) => r.status === 'degraded').map((r) => r.key);
  return { failing, degraded };
}

if (process.argv[1] && resolve(process.argv[1]).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase()) {
  const from = arg('from');
  const report = from ? JSON.parse(await readFile(from, 'utf8')) : await checkFeedHealth();
  const { failing, degraded } = summarize(report);
  for (const r of report.results) {
    console.log(`${r.status === 'ok' ? 'ok      ' : r.status === 'degraded' ? 'DEGRADED' : 'FAIL    '} ${r.key} (${r.ms}ms) ${r.detail}`);
  }
  const out = arg('report');
  if (out && !from) await writeFile(out, JSON.stringify(report, null, 2), 'utf8');
  const ghOut = process.env.GITHUB_OUTPUT;
  if (ghOut) {
    await appendFile(ghOut, `failing=${failing.join(',')}\ndegraded=${degraded.join(',')}\n`, 'utf8');
  } else {
    console.log(failing.length || degraded.length ? `failing: ${failing.join(',') || '-'}; degraded: ${degraded.join(',') || '-'}` : 'all feeds healthy');
  }
  if (flag('strict') && failing.length) {
    console.error(`::error title=Feed health::${failing.join(', ')} failing`);
    process.exit(1);
  }
}
