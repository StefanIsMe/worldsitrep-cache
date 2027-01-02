#!/usr/bin/env node
// Freshness gate for the watchdog workflow (and local runs).
// Reads every latest.json snapshot, reports ages, and exports which collector
// groups are stale via $GITHUB_OUTPUT. By default exit 0: staleness is a
// routing signal. With --strict (run AFTER the collectors) any non-optional
// group that is still stale exits 1, so the run goes red instead of hiding it.
import { appendFile, readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

// Thresholds sit well inside the site's own stale limits so the watchdog
// heals snapshots before visitors see a stale flag.
export const GROUPS = {
  ukraine: { maxAgeMin: 60, snapshots: ['ukraine-events/latest.json'] },
  theatres: {
    maxAgeMin: 60,
    snapshots: [
      'taiwan-events/latest.json', 'gaza-events/latest.json', 'iran-events/latest.json',
      'sahel-events/latest.json', 'korea-events/latest.json', 'arctic-events/latest.json',
      'us-election-events/latest.json', 'houthis-events/latest.json',
      'myanmar-events/latest.json',
      'france-events/latest.json',
      'greenland-events/latest.json',
      'nato-events/latest.json',
      // Cross-theatre digest built from the wires above (homepage ticker and
      // "Latest from the wires"); rebuilt with them, so it ages with them.
      'headlines-data/latest.json',
    ],
  },
  // 60 min: the heartbeat checks every 30 min, and the site flags markets/news older than 2h.
  cache: { maxAgeMin: 60, snapshots: ['markets-data/latest.json'] },
  // Hazards, events and news are rewritten only when their content changes
  // ("No meaningful change; left latest unchanged"), so a quiet hour is not a
  // failure. They are collected with the cache group every hour; only a full
  // day without a rewrite means a broken collector.
  quiet: { maxAgeMin: 24 * 60, snapshots: ['hazards-data/latest.json', 'events-data/latest.json', 'news-data/latest.json'] },
  // optional: traffic collectors are best-effort (continue-on-error upstream).
  traffic: { maxAgeMin: 75, optional: true, snapshots: ['commercial-data/latest.json', 'maritime-data/latest.json'] },
  daily: { maxAgeMin: 30 * 60, snapshots: ['taiwan-data/latest.json', 'arctic-data/latest.json'] },
  territory: { maxAgeMin: 30 * 60, snapshots: ['territory-daily/latest.json'] },
};
// NOTE: global-vessel-data is key-gated (AISSTREAM_API_KEY); its absence is
// expected on keyless setups and never counts as stale. The traffic step
// still attempts it opportunistically whenever traffic is stale.

export async function snapshotAgeMin(root, rel, nowMs = Date.now()) {
  try {
    const raw = JSON.parse(await readFile(resolve(root, rel), 'utf8'));
    let t = Date.parse(raw?.collectedAt);
    if (!Number.isFinite(t) && typeof raw?.time === 'number') {
      // OpenSky-shaped snapshots (commercial-data) carry unix `time`, not collectedAt.
      t = raw.time > 1e12 ? raw.time : raw.time * 1000;
    }
    if (!Number.isFinite(t)) return { rel, ageMin: null, state: 'unparseable' };
    // Live-wire collectors leave latest.json untouched when nothing changed and
    // record the check in a sibling status.json (checkedAt). A recent check
    // means the wire is current, so count it.
    try {
      const status = JSON.parse(await readFile(resolve(root, dirname(rel), 'status.json'), 'utf8'));
      const checked = Date.parse(status?.checkedAt);
      if (Number.isFinite(checked) && checked > t && status?.ok !== false) t = checked;
    } catch { /* no status.json: latest.json alone decides */ }
    return { rel, ageMin: (nowMs - t) / 60000, state: 'ok' };
  } catch (error) {
    if (error?.code === 'ENOENT') return { rel, ageMin: null, state: 'missing' };
    return { rel, ageMin: null, state: 'unreadable' };
  }
}

// Strict mode runs after the collectors, minutes after the gate, so a group
// that was just under its limit at the gate can cross it during the run.
// Allow half the limit again before calling it broken.
export const STRICT_GRACE = 1.5;

/** Groups still stale after collecting (optional groups excluded). */
export function strictFailures(report) {
  return Object.entries(report)
    .filter(([, r]) => !r.optional && r.snapshots.some((s) => s.state !== 'ok' || s.ageMin > r.maxAgeMin * STRICT_GRACE))
    .map(([g]) => g);
}

export async function checkFreshness(root = ROOT, nowMs = Date.now()) {
  const report = {};
  for (const [group, spec] of Object.entries(GROUPS)) {
    const snapshots = [];
    for (const rel of spec.snapshots) {
      snapshots.push(await snapshotAgeMin(root, rel, nowMs));
    }
    const stale = snapshots.some((s) => s.state !== 'ok' || s.ageMin > spec.maxAgeMin);
    report[group] = { stale, optional: !!spec.optional, maxAgeMin: spec.maxAgeMin, snapshots };
  }
  return report;
}

if (process.argv[1] && resolve(process.argv[1]).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase()) {
  const report = await checkFreshness();
  const staleGroups = Object.entries(report).filter(([, r]) => r.stale).map(([g]) => g);
  for (const [group, r] of Object.entries(report)) {
    const detail = r.snapshots.map((s) => `${s.rel}=${s.state === 'ok' ? s.ageMin.toFixed(0) + 'm' : s.state}`).join(' ');
    console.log(`${r.stale ? 'STALE ' : 'fresh '} ${group} (>${r.maxAgeMin}m): ${detail}`);
  }
  const out = process.env.GITHUB_OUTPUT;
  if (out) {
    const lines = Object.keys(GROUPS).map((g) => `stale_${g}=${staleGroups.includes(g) ? 'true' : 'false'}`).join('\n')
      + `\nfresh=${staleGroups.length === 0 ? 'true' : 'false'}\n`;
    await appendFile(out, lines, 'utf8');
  } else {
    console.log(staleGroups.length === 0 ? 'all fresh' : `stale groups: ${staleGroups.join(',')}`);
  }
  if (process.argv.includes('--strict')) {
    const failing = strictFailures(report);
    if (failing.length) {
      console.error(`::error title=Stale data after collecting::${failing.join(', ')} still stale after the collectors ran. Briefings are showing old data.`);
      process.exit(1);
    }
    console.log('strict: every required snapshot is fresh');
  }
}
