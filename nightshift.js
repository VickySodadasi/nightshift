import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { command, crew, sonar } from './crew.js';
import { repository, requireSafe } from './repository.js';

function save(file, data) {
  writeFileSync(`${file}.tmp`, data, { flush: true });
  renameSync(`${file}.tmp`, file);
}

function report(s, result) {
  const issue = s.issue;
  return `# Nightshift ${s.day}\n\n${result}\n\n` +
    `Issue: ${issue ? `${issue.key} (${issue.rule}) ${issue.file}:${issue.line}` : 'none selected'}\n` +
    `Change: ${s.sha ? `removed one commented-out statement in ${s.sha}` : 'no verified commit'}\n` +
    `Tests: ${s.tests ?? 'not verified'} | Sonar gate: ${s.gate ?? 'not verified'}\n` +
    `PR: ${s.url ?? 'none recorded'}\n`;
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
    if (!s || (s.done && s.day !== day)) {
      s = { day, identity, branch: `nightshift/${day}-${randomUUID()}`, step: 'scout' };
    }
    requireSafe(JSON.stringify(s.identity) === JSON.stringify(identity), 'Run configuration changed');
    const dir = join(root, s.day);
    mkdirSync(dir, { recursive: true });
    const log = event => appendFileSync(join(dir, 'events.jsonl'), JSON.stringify({
      time: new Date(now()).toISOString(), step: s.step, event,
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
    const config = { run: command, ...options, tree: join(dir, 'tree') };
    const agents = crew(config);
    const repo = repository(config, s);
    const complete = result => {
      log(result);
      checkpoint({ done: result });
      return publish(result);
    };
    const next = (step, patch = {}) => {
      log('finished');
      checkpoint({ ...patch, step });
    };
    checkpoint({});
    try {
      while (true) {
        log('started');
        switch (s.step) {
          case 'scout': {
            const issue = await agents.scout();
            if (!issue) return complete('Skipped: no eligible open issue in the scanned results.');
            next('base', { issue });
            break;
          }
          case 'base': next('prepare', await repo.base()); break;
          case 'prepare':
            if (!(await repo.prepare())) return complete('Skipped: source is not a supported single-line statement.');
            next('fix');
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
            if (!(await repo.changed())) return complete('Skipped: Tirion made no changes.');
            await repo.validate();
            next('commit');
            break;
          }
          case 'commit': next('test', await repo.commit()); break;
          case 'test':
            try { await repo.test(); }
            catch (error) {
              checkpoint({ tests: 'failed or unavailable' });
              return complete(`Not pushed: ${error.message}. Tests did not pass.`);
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
            return complete(pass ? 'Ready for human review. Not merged.' : 'Quality gate failed. PR closed.');
          }
          default: throw new Error('Unknown checkpoint');
        }
      }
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
  requireSafe(SONAR_TOKEN && project && organization && TARGET_DIR && /^[\w][\w:-]*$/.test(script),
    'Check .env against .env.example');
  console.log(await night({ root: resolve('runs'), target: resolve(TARGET_DIR), project, organization,
    script, api: sonar(SONAR_TOKEN) }));
}
