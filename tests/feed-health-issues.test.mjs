import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { planIssueActions, syncIssues } from '../scripts/feed-health-issues.mjs';

const CTX = { runUrl: 'https://github.com/x/y/actions/runs/1', now: '2026-12-30T15:00:00.000Z' };
const report = (statuses) => ({ checkedAt: CTX.now, results: statuses.map(([key, status]) => ({ key, name: key, status, detail: 'd-' + key, ms: 1 })) });

// 1. New failure with no open issues -> create, consecutive starts at 1.
{
  const actions = planIssueActions(report([['api-x', 'fail']]), [], CTX);
  assert.equal(actions.length, 1);
  assert.equal(actions[0].type, 'create');
  assert.equal(actions[0].title, '[feed-health] api-x: fail');
  assert.match(actions[0].body, /^first_seen: 2026-12-30T15:00:00\.000Z$/m);
  assert.match(actions[0].body, /^consecutive: 1$/m);
}

// 2. Persisting failure -> update, consecutive bumps, first_seen kept.
{
  const open = [{ number: 7, title: '[feed-health] api-x: fail', body: 'key: api-x\nfirst_seen: 2026-12-30T14:00:00.000Z\nconsecutive: 3\n' }];
  const actions = planIssueActions(report([['api-x', 'fail']]), open, CTX);
  assert.equal(actions.length, 1);
  assert.equal(actions[0].type, 'update');
  assert.equal(actions[0].number, 7);
  assert.match(actions[0].body, /^first_seen: 2026-12-30T14:00:00\.000Z$/m);
  assert.match(actions[0].body, /^consecutive: 4$/m);
}

// 3. Status flip degraded->fail retitles; recovery closes with a comment.
{
  const open = [{ number: 8, title: '[feed-health] api-x: degraded', body: 'consecutive: 2\n' }];
  const [flip] = planIssueActions(report([['api-x', 'fail']]), open, CTX);
  assert.equal(flip.type, 'update');
  assert.equal(flip.title, '[feed-health] api-x: fail');
  const [close] = planIssueActions(report([['api-x', 'ok']]), open, CTX);
  assert.equal(close.type, 'close');
  assert.equal(close.number, 8);
  assert.match(close.comment, /Recovered/);
}

// 4. Healthy with no issues, and strangers' issues, are left alone.
{
  assert.deepEqual(planIssueActions(report([['api-x', 'ok']]), [], CTX), []);
  const open = [{ number: 9, title: '[feed-health] renamed-key: fail', body: '' }];
  assert.deepEqual(planIssueActions(report([['api-x', 'ok']]), open, CTX), [], 'orphaned keys are not touched');
}

// 5. End to end through a stubbed gh binary.
{
  const root = await mkdtemp(join(tmpdir(), 'gh-stub-'));
  const stub = join(root, 'gh-stub.mjs');
  const log = join(root, 'calls.jsonl');
  const list = join(root, 'list.json');
  await writeFile(stub, [
    `import { appendFile, readFile } from 'node:fs/promises';`,
    `await appendFile(process.env.STUB_LOG, JSON.stringify(process.argv.slice(2)) + '\\n');`,
    `if (process.argv[2] === 'issue' && process.argv[3] === 'list') process.stdout.write(await readFile(process.env.STUB_LIST, 'utf8'));`,
    ``,
  ].join('\n'));
  await writeFile(list, JSON.stringify([
    { number: 11, title: '[feed-health] api-old: fail', body: 'first_seen: 2026-12-30T13:00:00.000Z\nconsecutive: 5\n' },
    { number: 12, title: '[feed-health] api-back: fail', body: 'consecutive: 1\n' },
  ]));
  const reportPath = join(root, 'report.json');
  await writeFile(reportPath, JSON.stringify(report([['api-old', 'fail'], ['api-new', 'degraded'], ['api-back', 'ok']])));

  const oldBin = process.env.GH_BIN;
  process.env.GH_BIN = `${process.execPath} ${stub}`;
  process.env.STUB_LOG = log;
  process.env.STUB_LIST = list;
  process.env.GITHUB_REPOSITORY = 'StefanIsMe/worldsitrep-cache';
  process.env.GITHUB_RUN_ID = '99';
  try {
    const actions = await syncIssues({ reportPath });
    assert.equal(actions.length, 3);
    const calls = (await readFile(log, 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual(calls[0].slice(0, 2), ['issue', 'list']);
    const verbs = calls.slice(1).map((c) => c.slice(0, 2).join(' '));
    assert.deepEqual(verbs, ['issue edit', 'issue create', 'issue close']);
    assert.ok(calls[2].includes('[feed-health] api-new: degraded'));
    assert.ok(calls[3].includes('12'));
  } finally {
    if (oldBin === undefined) delete process.env.GH_BIN; else process.env.GH_BIN = oldBin;
    delete process.env.STUB_LOG;
    delete process.env.STUB_LIST;
    await rm(root, { recursive: true, force: true });
  }
}

console.log('feed-health issues tests passed');
