#!/usr/bin/env node
// Feed-health issue manager: turns a check-feed-health.mjs report into GitHub
// issues, one per failing/degraded check. Opens on first sight, refreshes the
// body while the problem persists (silent edit, no notification spam), and
// closes with a comment on recovery. Issues are matched by title prefix, so a
// renamed check key orphans its issue rather than touching a stranger's.
// Usage: node scripts/feed-health-issues.mjs --report=path
// Env: GH_TOKEN (used by gh), GITHUB_REPOSITORY, GITHUB_RUN_ID for run links,
//      GH_BIN to override the gh binary in tests ("<node> <stub>").
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const TITLE_PREFIX = '[feed-health]';

function arg(name) {
  const prefix = '--' + name + '=';
  const hit = process.argv.find((v) => v.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : null;
}

function gh(args) {
  const bin = (process.env.GH_BIN || 'gh').split(' ').filter(Boolean);
  return execFileSync(bin[0], [...bin.slice(1), ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

export function issueKey(title) {
  const m = String(title || '').match(/^\[feed-health\]\s+([a-z0-9-]+)/i);
  return m ? m[1].toLowerCase() : null;
}

export function parseBody(body) {
  const get = (name) => {
    const m = String(body || '').match(new RegExp('^' + name + ':\\s*(.+)$', 'im'));
    return m ? m[1].trim() : null;
  };
  return {
    key: get('key'),
    status: get('status'),
    firstSeen: get('first_seen'),
    consecutive: Number(get('consecutive')) || 0,
  };
}

export function issueTitle(key, status) {
  return `${TITLE_PREFIX} ${key}: ${status}`;
}

export function issueBody({ key, name, status, detail, runUrl, now, firstSeen, consecutive }) {
  return [
    'Auto-managed by the feed-health workflow (scripts/check-feed-health.mjs).',
    'It refreshes this issue while the problem persists and closes it on recovery.',
    status === 'degraded'
      ? 'DEGRADED means the site is still serving (snapshot fallback or aging data), not down.'
      : 'FAILING means the feed is erroring or missing.',
    '',
    `key: ${key}`,
    `name: ${name}`,
    `status: ${status}`,
    `first_seen: ${firstSeen}`,
    `last_seen: ${now}`,
    `consecutive: ${consecutive}`,
    `detail: ${detail}`,
    `run: ${runUrl}`,
    '',
  ].join('\n');
}

// Pure planner: report + open issues -> actions. Tested without gh.
export function planIssueActions(report, openIssues, { runUrl, now }) {
  const actions = [];
  const byKey = new Map();
  for (const issue of openIssues || []) {
    const key = issueKey(issue.title);
    if (key && !byKey.has(key)) byKey.set(key, issue);
  }
  for (const r of report.results || []) {
    const existing = byKey.get(r.key);
    if (r.status === 'ok') {
      if (existing) {
        actions.push({
          type: 'close', number: existing.number, key: r.key,
          comment: `Recovered at ${now}: ${r.name} — ${r.detail}`,
        });
      }
      continue;
    }
    if (existing) {
      const prev = parseBody(existing.body);
      const firstSeen = prev.firstSeen || now;
      const consecutive = prev.consecutive + 1;
      actions.push({
        type: 'update', number: existing.number, key: r.key,
        title: issueTitle(r.key, r.status),
        body: issueBody({ key: r.key, name: r.name, status: r.status, detail: r.detail, runUrl, now, firstSeen, consecutive }),
      });
    } else {
      actions.push({
        type: 'create', key: r.key,
        title: issueTitle(r.key, r.status),
        body: issueBody({ key: r.key, name: r.name, status: r.status, detail: r.detail, runUrl, now, firstSeen: now, consecutive: 1 }),
      });
    }
  }
  return actions;
}

export async function syncIssues({ reportPath }) {
  const report = JSON.parse(await readFile(reportPath, 'utf8'));
  const repo = process.env.GITHUB_REPOSITORY || 'StefanIsMe/worldsitrep-cache';
  const runId = process.env.GITHUB_RUN_ID || '0';
  const runUrl = `https://github.com/${repo}/actions/runs/${runId}`;
  const now = new Date().toISOString();
  let openIssues = [];
  try {
    openIssues = JSON.parse(gh(['issue', 'list', '--search', `${TITLE_PREFIX} in:title`, '--state', 'open', '--json', 'number,title,body', '--limit', '50']));
  } catch (e) {
    console.error('could not list feed-health issues: ' + String(e?.message || e).slice(0, 200));
    process.exitCode = 1;
    return [];
  }
  const actions = planIssueActions(report, openIssues, { runUrl, now });
  for (const a of actions) {
    if (a.type === 'create') {
      gh(['issue', 'create', '--title', a.title, '--body', a.body]);
      console.log(`opened: ${a.title}`);
    } else if (a.type === 'update') {
      gh(['issue', 'edit', String(a.number), '--title', a.title, '--body', a.body]);
      console.log(`updated: #${a.number} ${a.title}`);
    } else {
      gh(['issue', 'close', String(a.number), '--comment', a.comment]);
      console.log(`closed: #${a.number} ${a.key} (recovered)`);
    }
  }
  if (!actions.length) console.log('feed-health issues: no changes');
  return actions;
}

if (process.argv[1] && resolve(process.argv[1]).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase()) {
  const reportPath = arg('report');
  if (!reportPath) { console.error('usage: feed-health-issues.mjs --report=path'); process.exit(2); }
  await syncIssues({ reportPath });
}
