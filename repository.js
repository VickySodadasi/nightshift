import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { qualifyParseInt } from './parse-int.js';

export function requireSafe(ok, message) {
  if (!ok) throw new Error(message);
}

export function repository({ target, tree, run, script }, state) {
  const git = (...args) => run(target, 'git', ...args);
  // Older in-progress checkpoints always targeted main.
  const baseBranch = () => state.baseBranch ?? 'main';
  const work = (...args) => run(tree, 'git', ...args);
  const gh = (...args) => run(target, 'gh', ...args);
  const request = async (path, ...args) => JSON.parse(await gh('api', `repos/${state.repo}/${path}`, ...args));

  async function checkBranch() {
    requireSafe((await work('branch', '--show-current')).trim() === state.branch, 'Unexpected branch');
  }

  const description = () => state.issue.rule.endsWith(':S7773') ? 'Use Number.parseInt' : 'Remove commented-out code';

  async function expected() {
    const { file, line } = state.issue;
    const source = await git('show', `${state.base}:${file}`);
    if (state.issue.rule.endsWith(':S7773')) return qualifyParseInt(source, state.issue);
    requireSafe(state.issue.rule.endsWith(':S125'), 'Unsupported rule');
    const lines = source.split(/(?<=\n)/);
    if (!/^\s*\/\/\s*(?:const |let |var |return |[\w.]+\().*;\s*$/.test(lines[line - 1])) return null;
    lines.splice(line - 1, 1);
    return lines.join('');
  }

  async function validate() {
    await checkBranch();
    const { file } = state.issue;
    const changes = await work('diff', '--name-only', state.base, '--');
    const extra = await work('ls-files', '--others', '--exclude-standard');
    requireSafe(changes === `${file}\n` && !extra &&
      readFileSync(join(tree, file), 'utf8') === await expected(), 'Missing or out-of-scope fix');
  }

  async function checkedPR(pr) {
    requireSafe(pr.head.sha === state.sha && pr.head.ref === state.branch &&
      pr.head.repo.full_name === state.repo && pr.base.ref === baseBranch(), 'PR no longer matches tested commit');
    return pr;
  }

  return {
    async base() {
      const origin = (await git('remote', 'get-url', 'origin')).trim();
      const repo = origin.match(/^(?:https:\/\/github.com\/|git@github.com:)([\w.-]+\/[\w.-]+?)(?:\.git)?$/)?.[1];
      requireSafe(repo && (await git('remote', 'get-url', '--push', 'origin')).trim() === origin,
        'Expected a single GitHub origin');
      const ref = `refs/heads/${baseBranch()}`;
      const head = await git('ls-remote', '--symref', 'origin', 'HEAD');
      requireSafe(head.startsWith(`ref: ${ref}\tHEAD\n`), 'Sonar and Git default branches differ');
      await git('fetch', 'origin', ref);
      return { repo, base: (await git('rev-parse', 'FETCH_HEAD')).trim() };
    },
    async prepare() {
      const entry = await git('ls-tree', state.base, '--', state.issue.file);
      if (!entry.startsWith('100644 blob ') || await expected() === null) return false;
      if (!existsSync(join(tree, '.git'))) {
        await git('worktree', 'add', '-b', state.branch, tree, state.base);
      }
      await checkBranch();
      requireSafe((await work('rev-parse', 'HEAD')).trim() === state.base, 'Worktree moved');
      return true;
    },
    async changed() { return Boolean(await work('status', '--porcelain')); },
    validate,
    async commit() {
      await validate();
      const { file, key } = state.issue;
      if ((await work('rev-parse', 'HEAD')).trim() === state.base) {
        await work('commit', '-m', `${description()} (${key})`, '--', file);
      }
      const sha = (await work('rev-parse', 'HEAD')).trim();
      requireSafe((await work('show', '-s', '--format=%P', sha)).trim() === state.base &&
        (await work('diff', '--name-status', state.base, sha)) === `M\t${file}\n` &&
        !(await work('diff', '--summary', state.base, sha)) &&
        (await work('show', `${sha}:${file}`)) === await expected(), 'Unexpected commit');
      return { sha };
    },
    async test() {
      await checkBranch();
      requireSafe((await work('rev-parse', 'HEAD')).trim() === state.sha &&
        !(await work('status', '--porcelain')), 'Test tree changed');
      const cmd = JSON.parse(readFileSync(join(tree, 'package.json'))).scripts?.[script];
      requireSafe(cmd?.trim() && !/no test specified|^\s*(true|echo\b.*|exit 0)\s*$/i.test(cmd), 'Missing or placeholder tests');
      if (existsSync(join(tree, 'package-lock.json'))) await run(tree, 'npm', 'ci');
      await run(tree, 'npm', 'run', script);
      requireSafe(!(await work('diff', '--name-only', state.sha)), 'Tests modified tracked files');
    },
    async push() {
      const ref = `refs/heads/${state.branch}`;
      const remote = await git('ls-remote', 'origin', ref);
      if (!remote) await git('push', 'origin', `${state.sha}:${ref}`);
      else requireSafe(remote.startsWith(`${state.sha}\t`), 'Remote branch changed');
    },
    async open() {
      const head = `${state.repo.split('/')[0]}:${state.branch}`;
      const existing = await request(`pulls?state=all&head=${encodeURIComponent(head)}`);
      const pr = await checkedPR(existing[0] ?? await request('pulls', '-f', `head=${state.branch}`,
        '-f', `base=${baseBranch()}`, '-F', 'draft=true', '-f', `title=Clean up ${state.issue.key}`,
        '-f', `body=${description()} in ${state.issue.file}:${state.issue.line}. Awaiting SonarQube.`));
      requireSafe(pr.state === 'open' && pr.draft, 'Expected draft PR');
      return { number: pr.number, url: pr.html_url };
    },
    async check() {
      const data = await request(`commits/${state.sha}/check-runs?per_page=100`);
      return data.check_runs.find(c => c.app.slug === 'sonarcloud' && c.head_sha === state.sha &&
        c.pull_requests.some(pr => pr.number === state.number));
    },
    async finish(pass) {
      const pr = await checkedPR(await request(`pulls/${state.number}`));
      if (!pass && pr.state === 'closed' && !pr.merged) return;
      requireSafe(pr.state === 'open', 'PR already closed');
      if (!pass || pr.draft) await gh('pr', pass ? 'ready' : 'close', String(state.number), '-R', state.repo);
    },
  };
}
