# Nightshift

Run one SonarQube Cloud cleanup against a trusted GitHub repository. A successful run leaves **one unmerged PR ready for human review**. Nothing schedules itself. `npm start` is live: it can push a new branch, open a draft and change that PR's review state. `npm test` is local only.

## Setup

1. Use Node.js 22.18+ (or 24+), npm, Git, an authenticated `gh` CLI and a configured `tirion` CLI on one host. Run `npm ci --ignore-scripts` here. The lockfile uses the published `@future-agi` packages.
2. Configure Git author identity, push access and `gh auth login` for the same GitHub account. The target checkout must have `main` on a standard GitHub HTTPS or SSH `origin`. Use a dedicated checkout and a least-privilege account. Protect `main` and require review.
3. Enable SonarQube Cloud analysis of `main` and **draft pull requests**. The GitHub SonarCloud app must publish a check on the PR head that identifies the PR. Configure that check for the same Sonar project. Nightshift reads results; it doesn't install a scanner or change CI.
4. Copy `.env.example` to `.env` in this project. Set `SONAR_TOKEN` to a read token, `SONAR_PROJECT_KEY` and `SONAR_ORGANIZATION` to the Cloud keys, and `TARGET_DIR` to the target checkout's absolute path. `TEST_SCRIPT` names a real npm script, default `test`. If the target has `package-lock.json`, the worker runs `npm ci` before the script. Otherwise tests must run in a fresh checkout without installation. Don't put credentials in the target.
5. Verify that `tirion --prompt` works headlessly with your saved model profile and can edit the target under your permission rules. Requests needing interactive approval fail closed. No Vortex or separate Omega model key is required.

```sh
npm test
npm start
```

**Trust boundary:** the worker is a separate Git worktree, not an OS sandbox. Tirion and target tests execute locally with your user's filesystem access. Use a dedicated runner for trusted code only. The Sonar token is not forwarded in child environments, and raw worker output isn't logged. Keep `.env` private and outside the target checkout.

## What runs

- The Omega SDK runs two agents with local providers registered in Omega Core. The scout uses deterministic rules, not a paid model call. It reads up to 100 open `javascript:S125` or `typescript:S125` issues on `main` via `api/issues/search`, and selects at most one non-critical code smell. It skips unsupported paths and checks the chosen line against the fetched commit. Only a standalone `//` commented-out declaration, return or call ending in a semicolon is eligible. An unsupported selection ends the run; it doesn't try another issue.
- The fixer runs `tirion --prompt` on `nightshift/<date>-<uuid>` in `runs/<date>/tree`. Only deletion of that exact line is accepted. Nightshift checks the resulting commit and runs the target tests before pushing that SHA. Test failure or missing tests mean no push.
- GitHub gets a draft PR. Nightshift polls every 30 seconds for up to 20 minutes per invocation. It requires a completed SonarCloud check on the tested SHA for that PR **and** queries `api/qualitygates/project_status` with the project key and PR number. Only check success plus `OK` allows review. `ERROR` closes the PR. Missing, stale or inconclusive evidence leaves it unverified for retry. There is no merge operation. A passing gate doesn't prove the original issue disappeared on `main`.

## Recovery and reports

Read `runs/YYYY-MM-DD/morning.md` for the decision, issue, commit, tests, gate and PR. `events.jsonl` records UTC timestamps and step events. `state.json` is replaced atomically after steps. The SDK's in-process memory is not the recovery mechanism. A local SQLite transaction prevents concurrent runs (Node may print an experimental SQLite warning).

Run `npm start` again after interruption. An unfinished run takes precedence over a new date. Completed steps are skipped; a step interrupted mid-flight may run again. The runner checks existing edits, commits, remote refs and PRs before repeating those effects. Recognized model limits back off from one minute to one hour between attempts, saving the next retry time. A blocked step needs inspection before retrying. Don't edit the worktree or change target settings mid-run. A completed date returns its saved result, even if skipped or rejected.

Worktrees, installed dependencies and branches are retained for inspection; budget disk space accordingly. After review, remove completed worktrees with `git -C <target> worktree remove <absolute-tree-path>` before archiving old runs. Don't delete active state. Review existing open PRs before running on another date; issues stay open on `main` until humans merge fixes.

Optional cron example (host local time; supply absolute paths and a PATH including Node, npm, git, gh and tirion):

```cron
0 2 * * * cd /absolute/path/to/nightshift && npm start
```

The tests use real Omega agents, temporary Git worktrees, local bare remotes and npm scripts. Sonar, GitHub and Tirion responses are simulated. No live credentials are required.

## References

Adapted from the [Omega repository](https://github.com/future-agi/omega), `examples/cookbook/39-crash-safe-workflow` (checkpoint boundaries), `41-nightly-scheduled-agent` (one run per UTC date) and `52-supervise-cli-subagents` (bounded CLI execution and recovery). This single-host version uses a small explicit state machine rather than a separate queue or daemon. Cloud endpoints: [issues](https://sonarcloud.io/web_api/api/issues/search) and [quality gates](https://sonarcloud.io/web_api/api/qualitygates?deprecated=false&query=qualitygates).
