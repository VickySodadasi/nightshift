# Nightshift

Run a batch of SonarQube Cloud cleanups against a trusted GitHub repository, one issue at a time. Each verified fix leaves **its own unmerged PR ready for human review**. Nothing schedules itself. `npm start` is live: it can push a new branch, open a draft and change that PR's review state. `npm test` is local only.

## Setup

1. Use Node.js 22.18+ (or 24+), npm, Git, an authenticated `gh` CLI and a configured `tirion` CLI on one host. Run `npm ci --ignore-scripts` here. The lockfile uses the published `@future-agi` packages.
2. Configure Git author identity, push access and `gh auth login` for the same GitHub account. The default branch on the target's GitHub HTTPS or SSH `origin` must match the SonarQube primary branch (for example, `main` or `master`). Use a dedicated checkout and a least-privilege account. Protect that branch and require review.
3. Enable SonarQube Cloud analysis of the default branch and **draft pull requests**. The GitHub SonarCloud app must publish a check on the PR head that identifies the PR. Configure that check for the same Sonar project. Nightshift reads results; it doesn't install a scanner or change CI.
4. Copy `.env.example` to `.env` in this project. Set `SONAR_TOKEN` to a read token, `SONAR_PROJECT_KEY` and `SONAR_ORGANIZATION` to the Cloud keys, and `TARGET_DIR` to the target checkout's absolute path. `TEST_SCRIPT` names a real npm script, default `test`. If the target has `package-lock.json`, the worker runs `npm ci` before the script. Otherwise tests must run in a fresh checkout without installation. Don't put credentials in the target.
5. Verify that `tirion --prompt` works headlessly with your saved model profile and can edit the target under your permission rules. Requests needing interactive approval fail closed. No Vortex or separate Omega model key is required.

```sh
npm test
npm start -- --debug  # read-only, fresh Sonar scan
npm start            # live workflow
```

Debug mode bypasses saved runs and only queries SonarQube. It shows the primary branch, counts per page, each returned rule, status, file, line and decision, and totals. It doesn't print the token or raw responses, change checkpoints, invoke Tirion or create branches or PRs. “Eligible for source check” means the API metadata passed; the live workflow still checks the Git default branch, source, exact edit, tests and quality gate.

**Trust boundary:** the worker is a separate Git worktree, not an OS sandbox. Tirion and target tests execute locally with your user's filesystem access. Use a dedicated runner for trusted code only. The Sonar token is not forwarded in child environments, and raw worker output isn't logged. Keep `.env` private and outside the target checkout.

## What runs

- The Omega SDK runs two agents with local providers registered in Omega Core. The scout uses deterministic rules, not a paid model call. It discovers the primary branch via `api/project_branches/list`, reads all pages of OPEN and CONFIRMED JS/TS S125 and S7773 findings via `api/issues/search`, deduplicates by issue key and saves the queue. It allows only non-critical code smells matching these edits:
  - **S125:** remove a standalone `//` commented-out declaration, return or call ending in a semicolon.
  - **S7773:** only “Prefer Number.parseInt over parseInt”. The TypeScript parser checks for a bare call at the reported line and column (one unambiguous call if no column is supplied). It skips local bindings of `parseInt` or `Number`. Only insertion of `Number.` is accepted; arguments and radix must be unchanged. **No `isNaN`, `Math.trunc`, or other numeric rewrites.**
- For each issue the fixer starts from the fetched default branch, on a fresh `nightshift/<date>-<uuid>` branch in `runs/<date>/tree`, `tree-2`, etc. It runs `tirion --prompt` and compares the entire result to the expected one-edit file. Nightshift checks the resulting commit and runs the target tests before pushing that SHA. Test failure or missing tests mean no push.
- GitHub gets a draft PR. Nightshift polls every 30 seconds for up to 20 minutes per invocation. It requires a completed SonarCloud check on the tested SHA for that PR **and** queries `api/qualitygates/project_status` with the project key and PR number. Only check success plus `OK` allows review. `ERROR` closes the PR. Missing, stale or inconclusive evidence leaves it unverified for retry. There is no merge operation. A passing gate doesn't prove the original issue disappeared on the default branch.

## Recovery and reports

Read `runs/YYYY-MM-DD/morning.md` for each issue's decision, commit, tests, gate and PR. A skip, failed test, closed PR or review-ready PR advances the queue. A blocked step or unverified analysis pauses the batch; restart to retry that issue before moving on. `events.jsonl` records UTC timestamps and step events. `state.json` is replaced atomically after steps. The SDK's in-process memory is not the recovery mechanism. A local SQLite transaction prevents concurrent runs (Node may print an experimental SQLite warning).

Run `npm start` again after interruption. An unfinished run takes precedence over a new date. Each transition to the next issue saves the previous outcome and the remaining queue together. Restarting doesn't rescan or repeat completed issues. Completed steps are skipped; a step interrupted mid-flight may run again. The runner checks existing edits, commits, remote refs and PRs before repeating those effects. Recognized model limits back off from one minute to one hour between attempts, saving the next retry time. A blocked step needs inspection before retrying. Don't edit the worktree or change target settings mid-run. A completed batch returns its saved result for that date. An empty scan with no selected issues is retried on the next invocation, even on the same day.

Worktrees, installed dependencies and branches are retained for inspection; budget disk space accordingly. After review, remove completed worktrees with `git -C <target> worktree remove <absolute-tree-path>` before archiving old runs. Don't delete active state. Review existing open PRs before running on another date; issues stay open on the default branch until humans merge fixes.

Optional cron example (host local time; supply absolute paths and a PATH including Node, npm, git, gh and tirion):

```cron
0 2 * * * cd /absolute/path/to/nightshift && npm start
```

The tests use real Omega agents, temporary Git worktrees, local bare remotes and npm scripts. Sonar, GitHub and Tirion responses are simulated. No live credentials are required.

## References

Adapted from the [Omega repository](https://github.com/future-agi/omega), `examples/cookbook/39-crash-safe-workflow` (checkpoint boundaries), `41-nightly-scheduled-agent` (one run per UTC date) and `52-supervise-cli-subagents` (bounded CLI execution and recovery). This single-host version uses a small explicit state machine rather than a separate queue or daemon. Cloud endpoints: [issues](https://sonarcloud.io/web_api/api/issues/search) and [quality gates](https://sonarcloud.io/web_api/api/qualitygates?deprecated=false&query=qualitygates).
