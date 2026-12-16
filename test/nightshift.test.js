import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { night } from '../nightshift.js';
import { command, select, sonar } from '../crew.js';

const issue = { component: 'sample:app.js', line: 1, key: 'A-1', status: 'OPEN',
  rule: 'javascript:S125', type: 'CODE_SMELL', severity: 'MINOR' };

test('selection rejects unsafe, resolved and unrelated findings', () => {
  for (const patch of [{ status: 'FIXED' }, { type: 'BUG' }, { severity: 'CRITICAL' },
    { component: 'sample:../app.js' }, { component: 'other:app.js' }, { rule: 'javascript:S123' }]) {
    assert.equal(select([{ ...issue, ...patch }], 'sample'), null);
  }
});

async function fixture(t, changes = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'nightshift-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const target = join(dir, 'repo');
  const git = (...args) => command(dir, 'git', ...args);
  await git('init', '--bare', '-b', 'main', 'remote');
  await git('clone', 'remote', target);
  await git('-C', target, 'config', 'user.name', 'Test');
  await git('-C', target, 'config', 'user.email', 'test@example.invalid');
  writeFileSync(join(target, 'app.js'), '// old();\nrun();\n');
  writeFileSync(join(target, 'package.json'), JSON.stringify({ scripts: {
    test: changes.script ?? 'node --check app.js',
  } }));
  await git('-C', target, 'add', '.');
  await git('-C', target, 'commit', '-m', 'Baseline');
  await git('-C', target, 'push', 'origin', 'main');
  let clock = Date.UTC(2026, 0, 1);
  const root = join(dir, 'runs');
  const state = () => JSON.parse(readFileSync(join(root, '2026-01-01/state.json')));
  const calls = [];
  let pr;
  const opts = {
    project: 'sample', organization: 'org', target, script: 'test', root,
    now: () => clock, wait: async ms => { clock += ms; },
    api: sonar('fixture', async (url, options) => {
      assert.equal(options.headers.Authorization, 'Bearer fixture');
      calls.push(url.pathname);
      if (url.pathname === '/api/issues/search') return Response.json({ issues: changes.issues ?? [issue] });
      assert.equal(url.pathname, '/api/qualitygates/project_status');
      assert.equal(url.searchParams.get('pullRequest'), '7');
      return Response.json({ projectStatus: { status: changes.gate ?? 'OK' } });
    }),
    async run(cwd, bin, ...args) {
      calls.push(`${bin} ${args[0]}`);
      if (bin === 'git' && args[0] === 'remote') return 'git@github.com:org/repo.git';
      if (bin === 'tirion') {
        assert.equal(args[0], '--prompt');
        assert.match(args[1], /app.js:1/);
        if (changes.limited) { changes.limited = false; return 'usage limit'; }
        writeFileSync(join(cwd, 'app.js'), changes.bad ? 'malformed' : 'run();\n');
        return 'done';
      }
      if (bin !== 'gh') return command(cwd, bin, ...args);
      if (args[0] === 'pr') { calls.push(args[1]); return ''; }
      if (args[1].includes('pulls?')) return JSON.stringify(pr ? [pr] : []);
      if (args[1].endsWith('/pulls')) {
        calls.push('create');
        assert.ok(args.includes('draft=true'));
        const { sha, branch, repo } = state();
        pr = { number: 7, html_url: 'PR-7', head: { sha, ref: branch, repo: { full_name: repo } },
          base: { ref: 'main' }, state: 'open', draft: true };
        if (changes.crash) throw new Error('lost create response');
      }
      if (args[1].endsWith('/pulls/7') || args[1].endsWith('/pulls')) return JSON.stringify(pr);
      assert.match(args[1], /check-runs/);
      return JSON.stringify({ check_runs: [{ app: { slug: 'sonarcloud' }, head_sha: changes.stale ? 'old' : pr.head.sha,
        pull_requests: [{ number: 7 }], status: 'completed', conclusion: changes.gate === 'ERROR' ? 'failure' : 'success' }] });
    },
  };
  return { start: () => night(opts), calls, state, root };
}

test('real worktree, tests and local push; recover a lost PR response without duplicating work', async t => {
  const { start, calls, state, root } = await fixture(t, { limited: true, crash: true });
  await assert.rejects(start, /lost create response/);
  assert.equal(state().step, 'open');
  assert.match(await start(), /Ready for human review/);
  assert.equal(await start(), readFileSync(join(root, '2026-01-01/morning.md'), 'utf8'));
  assert.equal(calls.filter(c => c === 'tirion --prompt').length, 2);
  for (const event of ['create', 'git push', 'npm run', 'gh pr']) assert.equal(calls.filter(c => c === event).length, 1);
  assert.equal(state().gate, 'OK');
  assert.ok(calls.includes('ready'));
  const events = readFileSync(join(root, '2026-01-01/events.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.ok(events.every(e => Date.parse(e.time)));
  assert.ok(events.some(e => e.event.includes('retry in 60s')));
});

test('no eligible issue stops before editing', async t => {
  const { start, calls } = await fixture(t, { issues: [] });
  assert.match(await start(), /Skipped/);
  assert.deepEqual(calls, ['/api/issues/search']);
});

for (const script of ['node --check missing.js', 'echo "Error: no test specified" && exit 1']) {
  test(`no push for ${script}`, async t => {
    const { start, calls } = await fixture(t, { script });
    assert.match(await start(), /Not pushed/);
    assert.ok(!calls.includes('git push'));
  });
}

test('reject unexpected edits before committing', async t => {
  const { start, calls } = await fixture(t, { bad: true });
  await assert.rejects(start, /out-of-scope/);
  assert.ok(!calls.includes('git commit'));
});

test('failed Sonar gate closes the draft', async t => {
  const { start, calls } = await fixture(t, { gate: 'ERROR' });
  assert.match(await start(), /PR closed/);
  assert.ok(calls.includes('close') && !calls.includes('ready'));
});

test('stale check leaves draft unverified; resume polls without re-running tests', async t => {
  const options = { stale: true };
  const { start, calls, state } = await fixture(t, options);
  assert.match(await start(), /Unverified/);
  assert.equal(state().step, 'gate');
  assert.ok(!calls.includes('gh pr'));
  options.stale = false;
  assert.match(await start(), /Ready for human review/);
  assert.equal(calls.filter(c => c === 'npm run').length, 1);
});
