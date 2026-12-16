import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { night } from '../nightshift.js';
import { qualifyParseInt } from '../parse-int.js';
import { command, debugScan, select, sonar } from '../crew.js';

const issue = { component: 'sample:app.js', line: 1, key: 'A-1', status: 'OPEN',
  rule: 'javascript:S125', type: 'CODE_SMELL', severity: 'MINOR' };

test('selection rejects unsafe, resolved and unrelated findings', () => {
  for (const patch of [{ status: 'FIXED' }, { type: 'BUG' }, { severity: 'CRITICAL' },
    { component: 'sample:../app.js' }, { component: 'other:app.js' }, { rule: 'javascript:S123' }]) {
    assert.deepEqual(select([{ ...issue, ...patch }], 'sample'), []);
  }
});

const parseIssue = { ...issue, key: 'A-2', line: 2, rule: 'javascript:S7773',
  message: 'Prefer `Number.parseInt` over `parseInt`.', textRange: { startLine: 2, startOffset: 10 } };

test('allow only the parseInt recommendation, never other number rewrites', () => {
  for (const message of ['Prefer `Number.isNaN` over `isNaN`.', 'Prefer Math.trunc over parseInt.',
    'Prefer Number.parseFloat over parseFloat.', undefined]) {
    assert.deepEqual(select([{ ...parseIssue, message }], 'sample'), []);
  }
  const tsIssue = { ...parseIssue, rule: 'typescript:S7773', message: 'Prefer Number.parseInt over parseInt' };
  assert.equal(select([tsIssue], 'sample')[0].offset, 10);
  assert.deepEqual(select([{ ...tsIssue, rule: 'typescript:S9999' }], 'sample'), []);
});

test('debug follows pages and explains decisions without exposing the token', async () => {
  const token = 'test-secret-123';
  const lines = [];
  const pages = [
    [{ ...parseIssue, component: 'sample:../helpers/commonmark.js' },
      { ...parseIssue, message: 'Prefer `Number.isNaN` over `isNaN`.' }],
    [{ ...parseIssue, component: 'sample:src/helpers/commonmark.js', status: 'CONFIRMED', line: 81,
      textRange: { startLine: 81, startOffset: 32 } }, { ...issue, component: `sample:${token}.js`, status: 'CLOSED' }],
  ];
  const api = async (endpoint, params) => {
    if (endpoint === 'project_branches/list') return { branches: [{ name: 'main' }, { name: 'master', isMain: true }] };
    assert.equal(endpoint, 'issues/search');
    assert.equal(params.branch, 'master');
    assert.equal(params.statuses, 'OPEN,CONFIRMED');
    assert.ok(params.rules.split(',').includes('javascript:S7773'));
    return { paging: { pageIndex: Number(params.p), total: 4 }, issues: pages[params.p - 1] };
  };
  await debugScan({ api, project: 'sample' }, token, line => lines.push(line));
  assert.ok(!lines.join('').includes(token));
  const rows = lines.map(JSON.parse);
  assert.deepEqual(rows.at(-1), { returned: 4, eligible: 1, rejected: 3 });
  assert.match(rows[2].decision, /unsafe path/);
  assert.match(rows[3].decision, /not the exact/);
  assert.deepEqual(rows[4], { rule: 'javascript:S7773', status: 'CONFIRMED', file: 'src/helpers/commonmark.js',
    line: 81, decision: 'eligible for source check' });
  assert.match(rows[5].decision, /status/);
  await assert.rejects(debugScan({ api: async () => { throw Error(token); } }, token),
    error => !error.message.includes(token));
});

test('only qualify one unshadowed bare call at the reported position', () => {
  const location = { file: 'src/input.ts', line: 1 };
  for (const source of ['Number.parseInt(x)', 'obj.parseInt(x)', '// parseInt(x)', '"parseInt(x)"',
    'parseInt(x) + parseInt(y)', 'function f(parseInt) { return parseInt(x); }',
    'const Number = custom; parseInt(x);', 'isNaN(x)', 'Math.trunc(x)']) {
    assert.equal(qualifyParseInt(source, location), null, source);
  }
  const input = 'parseInt(x) + parseInt(y, 16);\r\n';
  assert.equal(qualifyParseInt(input, { ...location, offset: 14 }), 'parseInt(x) + Number.parseInt(y, 16);\r\n');
  assert.equal(qualifyParseInt(input, { ...location, offset: 3 }), null);
});

async function fixture(t, changes = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'nightshift-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const target = join(dir, 'repo');
  const git = (...args) => command(dir, 'git', ...args);
  const branch = changes.branch ?? 'main';
  await git('init', '--bare', '-b', branch, 'remote');
  await git('clone', 'remote', target);
  await git('-C', target, 'config', 'user.name', 'Test');
  await git('-C', target, 'config', 'user.email', 'test@example.invalid');
  writeFileSync(join(target, 'app.js'), '// old();\nconst n = parseInt(text, 16);\n');
  writeFileSync(join(target, 'package.json'), JSON.stringify({ scripts: {
    test: changes.script ?? 'node --check app.js',
  } }));
  await git('-C', target, 'add', '.');
  await git('-C', target, 'commit', '-m', 'Baseline');
  await git('-C', target, 'push', 'origin', branch);
  let clock = Date.UTC(2026, 0, 1);
  const root = join(dir, 'runs');
  const state = () => JSON.parse(readFileSync(join(root, '2026-01-01/state.json')));
  const calls = [];
  const prs = new Map();
  const opts = {
    project: 'sample', organization: 'org', target, script: 'test', root,
    now: () => clock, wait: async ms => { clock += ms; },
    api: sonar('fixture', async (url, options) => {
      assert.equal(options.headers.Authorization, 'Bearer fixture');
      calls.push(url.pathname);
      if (url.pathname === '/api/project_branches/list') {
        return Response.json({ branches: [{ name: changes.sonarBranch ?? branch, isMain: true }] });
      }
      if (url.pathname === '/api/issues/search') {
        assert.equal(url.searchParams.get('branch'), changes.sonarBranch ?? branch);
        return Response.json({ issues: changes.issues ?? [issue] });
      }
      assert.equal(url.pathname, '/api/qualitygates/project_status');
      assert.equal(url.searchParams.get('pullRequest'), String(state().number));
      return Response.json({ projectStatus: { status: changes.gates?.[state().number] ?? changes.gate ?? 'OK' } });
    }),
    async run(cwd, bin, ...args) {
      calls.push(`${bin} ${args[0]}`);
      if (bin === 'git' && args[0] === 'remote') return 'git@github.com:org/repo.git';
      if (bin === 'tirion') {
        assert.equal(args[0], '--prompt');
        assert.match(args[1], new RegExp(`app.js:${state().issue.line}`));
        if (changes.limited) { changes.limited = false; return 'usage limit'; }
        const file = join(cwd, 'app.js');
        const before = readFileSync(file, 'utf8');
        assert.equal(before, '// old();\nconst n = parseInt(text, 16);\n');
        const after = args[1].includes('Number.parseInt') ? before.replace('parseInt', 'Number.parseInt') : before.replace('// old();\n', '');
        writeFileSync(file, changes.edit ? changes.edit(after) : after);
        return 'done';
      }
      if (bin !== 'gh') return command(cwd, bin, ...args);
      if (args[0] === 'pr') { calls.push(args[1]); return ''; }
      let pr = prs.get(state().branch);
      if (args[1].includes('pulls?')) return JSON.stringify(pr ? [pr] : []);
      if (args[1].endsWith('/pulls')) {
        calls.push('create');
        assert.ok(args.includes('draft=true'));
        assert.ok(args.includes(`base=${changes.branch ?? 'main'}`));
        const { sha, branch, repo } = state();
        const number = 7 + prs.size;
        pr = { number, html_url: `PR-${number}`, head: { sha, ref: branch, repo: { full_name: repo } },
          base: { ref: changes.branch ?? 'main' }, state: 'open', draft: true };
        prs.set(branch, pr);
        if (changes.crash || number === changes.crashAt) throw new Error('lost create response');
      }
      if (args[1].endsWith(`/pulls/${pr.number}`) || args[1].endsWith('/pulls')) return JSON.stringify(pr);
      assert.match(args[1], /check-runs/);
      return JSON.stringify({ check_runs: [{ app: { slug: 'sonarcloud' }, head_sha: changes.stale ? 'old' : pr.head.sha,
        pull_requests: [{ number: pr.number }], status: 'completed', conclusion: changes.gate === 'ERROR' ? 'failure' : 'success' }] });
    },
  };
  return { start: () => night(opts), calls, state, root, prs };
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

test('resume the second issue without repeating the first or carrying over its failed gate', async t => {
  const { start, calls, state, prs } = await fixture(t, {
    issues: [issue, issue, { ...parseIssue, message: 'Prefer Number.isNaN over isNaN.' }, parseIssue],
    gates: { 7: 'ERROR', 8: 'OK' }, crashAt: 8,
  });
  await assert.rejects(start, /lost create response/);
  assert.equal(state().finished[0].issue.key, issue.key);
  assert.equal(state().issue.key, parseIssue.key);
  assert.equal(state().gate, undefined);
  assert.equal(state().step, 'open');
  const text = await start();
  assert.match(text, /PR closed.*PR-7.*Ready for human review.*Number\.parseInt/s);
  assert.match(text, /PR-8/);
  assert.equal(await start(), text);
  assert.equal(prs.size, 2);
  assert.notEqual(state().finished[0].sha, state().sha);
  assert.deepEqual(calls.filter(c => ['close', 'ready', 'npm run', 'create', 'git push', 'tirion --prompt',
    '/api/issues/search', '/api/qualitygates/project_status'].includes(c)), [
    '/api/issues/search', 'tirion --prompt', 'npm run', 'git push', 'create', '/api/qualitygates/project_status', 'close',
    'tirion --prompt', 'npm run', 'git push', 'create', '/api/qualitygates/project_status', 'ready',
  ]);
});

test('skips unsupported source, then independently rejects failing tests for each fix', async t => {
  const { start, calls } = await fixture(t, { script: 'node --check missing.js',
    issues: [{ ...parseIssue, key: 'stale', textRange: { startLine: 2, startOffset: 1 } }, issue, parseIssue] });
  const report = await start();
  assert.match(report, /Skipped/);
  assert.equal(report.match(/Not pushed/g).length, 2);
  assert.equal(calls.filter(c => c === 'npm run').length, 2);
  assert.ok(!calls.includes('git push'));
});

test('recheck an empty scan on the same day and target master through PR verification', async t => {
  const options = { branch: 'master', issues: [] };
  const { start, calls } = await fixture(t, options);
  assert.match(await start(), /Skipped/);
  options.issues = [{ ...parseIssue, status: 'CONFIRMED' }];
  assert.match(await start(), /Ready for human review/);
  assert.equal(calls.filter(c => c === 'create').length, 1);
});

test('mismatched default branches stop before editing', async t => {
  const { start, calls } = await fixture(t, { sonarBranch: 'master' });
  await assert.rejects(start, /default branches differ/);
  assert.ok(!calls.includes('tirion --prompt'));
});

test('no eligible issue stops before editing', async t => {
  const { start, calls } = await fixture(t, { issues: [] });
  assert.match(await start(), /Skipped/);
  assert.deepEqual(calls, ['/api/project_branches/list', '/api/issues/search']);
});

for (const script of ['node --check missing.js', 'echo "Error: no test specified" && exit 1']) {
  test(`no push for ${script}`, async t => {
    const { start, calls } = await fixture(t, { script });
    assert.match(await start(), /Not pushed/);
    assert.ok(!calls.includes('git push'));
  });
}

test('reject unexpected edits before committing', async t => {
  const { start, calls } = await fixture(t, { edit: () => 'malformed' });
  await assert.rejects(start, /out-of-scope/);
  assert.ok(!calls.includes('git commit'));
});

test('reject changing the radix alongside Number.parseInt', async t => {
  const { start, calls } = await fixture(t, { issues: [parseIssue], edit: source => source.replace('16', '10') });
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
