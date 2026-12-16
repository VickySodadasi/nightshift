import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { command, crew, debugScan, sonar } from './crew.js';
import { repository, requireSafe } from './repository.js';

function save(file, data) {
  writeFileSync(`${file}.tmp`, data, { flush: true });
  renameSync(`${file}.tmp`, file);
}

function report(s, result) {
  const entries = [...(s.finished ?? []), { ...s, result }];
  return `# Nightshift ${s.day}\n\n` + entries.map(summary).join('\n') +
    `\nRemaining after current issue: ${s.pending?.length ?? 0}\n`;
}

function summary({ issue, result, sha, tests, gate, url }) {
  const change = issue?.rule.endsWith(':S7773') ? 'used Number.parseInt for one call' : 'removed one commented-out statement';
  return `${result}\n\n` +
    `Issue: ${issue ? `${issue.key} (${issue.rule}) ${issue.file}:${issue.line}` : 'none selected'}\n` +
    `Change: ${sha ? `${change} in ${sha}` : 'no verified commit'}\n` +
    `Tests: ${tests ?? 'not verified'} | Sonar gate: ${gate ?? 'not verified'}\n` +
    `PR: ${url ?? 'none recorded'}\n`;
}

export async function night(options) {
  const { root, project, target, script, organization, api, wait = sleep, now = Date.now } = options;
  const day = new Date(now()).toISOString().slice(0, 10);
  mkdirSync(root, { recursive: true });
  // A single-host lock released by the OS on crash. State itself is atomic JSON.
  const lock = new DatabaseSync(join(root, 'lock.sqlite'));
  try {
    lock.exec('BEGIN IMMEDIATE');
    const identity = { project, target, script, organization };
    const previous = readdirSync(root).filter(name => /^\d{4}-\d\d-\d\d$/.test(name))
      .sort().reverse().map(name => join(root, name, 'state.json')).find(existsSync);
    let s = previous && JSON.parse(readFileSync(previous));
    // An empty scan has no work to replay; allow a fresh query even on the same day.
    if (!s || (s.done && (s.day !== day || (!s.issue && s.step === 'scout')))) {
      s = { day, identity, branch: `nightshift/${day}-${randomUUID()}`, step: 'scout' };
    }
    requireSafe(JSON.stringify(s.identity) === JSON.stringify(identity), 'Run configuration changed');
    const dir = join(root, s.day);
    mkdirSync(dir, { recursive: true });
    const log = event => appendFileSync(join(dir, 'events.jsonl'), JSON.stringify({
      time: new Date(now()).toISOString(), issue: s.issue?.key, step: s.step, event,
    }) + '\n');
    const checkpoint = patch => {
      Object.assign(s, patch);
      save(join(dir, 'state.json'), JSON.stringify(s, null, 2));
    };
    const publish = result => {
      const text = report(s, result);
      save(join(dir, 'morning.md'), text);
      return text;
    };
    if (s.done) return publish(s.done);
    let agents, repo;
    const connect = () => {
      const index = s.finished?.length ?? 0;
      const tree = join(dir, index ? `tree-${index + 1}` : 'tree');
      const config = { run: command, ...options, tree };
      agents = crew(config);
      repo = repository(config, s);
    };
    const complete = result => {
      log(result);
      if (!s.pending?.length) {
        checkpoint({ done: result });
        return;
      }
      // Record the outcome and activate the next issue in one atomic replacement.
      // Never carry a SHA, retry timer, test result or gate across issue boundaries.
      const { issue, branch, sha, tests, gate, url, number } = s;
      const finished = [...(s.finished ?? []), { issue, branch, sha, tests, gate, url, number, result }];
      const [current, ...pending] = s.pending;
      s = { day: s.day, identity, baseBranch: s.baseBranch, finished, pending, issue: current, step: 'base',
        branch: `nightshift/${s.day}-${randomUUID()}` };
      checkpoint({});
      connect();
    };
    const next = (step, patch = {}) => {
      log('finished');
      checkpoint({ ...patch, step });
    };
    checkpoint({});
    try {
      connect();
      while (!s.done) {
        log('started');
        switch (s.step) {
          case 'scout': {
            const { baseBranch, candidates: [issue, ...pending] } = await agents.scout();
            if (!issue) complete('Skipped: no eligible open issue in the scanned results.');
            else next('base', { baseBranch, issue, pending });
            break;
          }
          case 'base': next('prepare', await repo.base()); break;
          case 'prepare':
            if (await repo.prepare()) next('fix');
            else complete('Skipped: source does not match a safe edit.');
            break;
          case 'fix': {
            if (s.retryAt > now()) await wait(s.retryAt - now());
            if (!(await repo.changed())) {
              const status = await agents.fix(s.issue);
              if (status === 'limited') {
                const attempts = (s.attempts ?? 0) + 1;
                const delay = Math.min(3600, 60 * 2 ** (attempts - 1));
                checkpoint({ attempts, retryAt: now() + delay * 1000 });
                log(`model limited; retry in ${delay}s`);
                publish('Waiting for model usage limits to reset.');
                break;
              }
            }
            if (!(await repo.changed())) {
              complete('Skipped: Tirion made no changes.');
              break;
            }
            await repo.validate();
            next('commit');
            break;
          }
          case 'commit': next('test', await repo.commit()); break;
          case 'test':
            try { await repo.test(); }
            catch (error) {
              checkpoint({ tests: 'failed or unavailable' });
              complete(`Not pushed: ${error.message}. Tests did not pass.`);
              break;
            }
            next('push', { tests: 'passed' });
            break;
          case 'push': await repo.push(); next('open'); break;
          case 'open': next('gate', await repo.open()); break;
          case 'gate': {
            const end = now() + 20 * 60_000;
            while (now() < end) {
              const check = await repo.check();
              log(`Sonar check: ${check?.status ?? 'absent'}`);
              if (check?.status === 'completed') {
                const response = await api('qualitygates/project_status', { projectKey: project, pullRequest: s.number });
                const gate = response.projectStatus?.status;
                if (gate === 'ERROR' || (gate === 'OK' && check.conclusion === 'success')) {
                  next('finish', { gate });
                  break;
                }
              }
              await wait(30_000);
            }
            if (s.step === 'gate') {
              log('analysis unverified');
              return publish('Unverified: timed out waiting for matching analysis. Draft left for retry.');
            }
            break;
          }
          case 'finish': {
            const pass = s.tests === 'passed' && s.gate === 'OK';
            await repo.finish(pass);
            complete(pass ? 'Ready for human review. Not merged.' : 'Quality gate failed. PR closed.');
            break;
          }
          default: throw new Error('Unknown checkpoint');
        }
      }
      return publish(s.done);
    } catch (error) {
      const reason = String(error.message).replaceAll(process.env.SONAR_TOKEN || '\0', '[redacted]').slice(0, 200);
      log(`blocked: ${reason}`);
      publish(`Blocked at ${s.step}: ${reason}. Restart to resume.`);
      throw new Error(reason);
    }
  } finally { lock.close(); }
}

if (import.meta.main) {
  const { SONAR_TOKEN, SONAR_PROJECT_KEY: project, SONAR_ORGANIZATION: organization,
    TARGET_DIR, TEST_SCRIPT: script = 'test' } = process.env;
  requireSafe(SONAR_TOKEN && project && organization, 'Check Sonar settings in .env');
  const config = { project, organization, api: sonar(SONAR_TOKEN) };
  if (process.argv.length === 3 && process.argv[2] === '--debug') {
    await debugScan(config, SONAR_TOKEN);
  } else {
    requireSafe(process.argv.length === 2, 'Use npm start or npm start -- --debug');
    requireSafe(TARGET_DIR && /^[\w][\w:-]*$/.test(script), 'Check .env against .env.example');
    console.log(await night({ ...config, root: resolve('runs'), target: resolve(TARGET_DIR), script }));
  }
}
