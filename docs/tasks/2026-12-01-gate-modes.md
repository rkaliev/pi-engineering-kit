# Gate modes for projects with CI and a server reviewer

Status: in progress
<!-- draft → design approved (YYYY-MM-DD) → plan approved (YYYY-MM-DD) → in progress. Lives only on its work branch at docs/tasks/YYYY-MM-DD-<slug>.md: when the work is finished, what lasts moves to docs/ and this file is deleted. -->
Base: 98dec66
Links: workspace study of fortune-os gates (2026-11-30); 0.44.0 task (lighter local review, released); FRAMEWORK-SOURCES §11.58

<!-- One file per piece of work, standing in for a tracker issue: the sections before Plan are its description. Each section answers one question and never repeats another. Keep every heading; write "None" instead of deleting a section. -->

<details><summary>Original request</summary>

да, я бы хотел взять лучшее и где то ослабить локальные проверки на подобие fortune os, щас часто вызывается у нас verify это очень много времени, много циклов ревью локальных, CI у нас пока нет, но я бы хотел чтоб у нас была развилка если есть CI и отдельный ревьюер, то мы ведем себя как fortune-os если же этого нет и работа локальная тогда ревью есть и как у fortune в плане того что ревью после тестов и тд.
автомерж я бы забрал тоже, и вот про хуки клод кода, мне кажется у них проще изза этого быстрее работает.
гит хуки я бы у них взял концепцию, только у нас видишь стеки могут быть разные.

(2026-12-01: "давай продолжим" — the next task after 0.44.0.)

</details>

## Intent

A project with CI on its pull requests, or a reviewer that reviews them on the server, can tell the kit so, and the kit then leaves the slow checks and the review to the server, as fortune-os does, while it still makes sure nothing broken is pushed and the agent waits for CI and the review before calling the work done.

## Context

Today the verify gate sends the agent back at Stop for every unverified edit with the full command set, and the review gate needs a local reviewer's `Yes` before a PR can even open, whatever the project's CI and reviewers do. 0.44.0 lightened the local review; this task adds the modes decided on 2026-11-30: two explicit keys, a `fast` tier, and the server taking over checks and review.

## Success criteria

| # | Criterion (observable, testable) | How it is verified |
|---|---|---|
| 1 | `guard.json` accepts `checks: "local" \| "ci"`, `review: "local" \| "server"` and an optional `reviewCheck: "<check name>"`; both modes default to `local`; any other value is reported once and treated as `local`. `verify.json` accepts `fast: [commands]`; a missing list or one naming an unknown command makes `fast` every command, reported once | unit tests of config resolution (both editions) |
| 2 | `checks: ci`: Stop never sends the agent back for unverified edits; `checks: local` behaves as today | hook e2e (Claude), extension test (pi) |
| 3 | `checks: ci`: a push of the agent's own branch, `gh pr create`/`glab mr create` and a push to a PR branch are refused (pi: asked) unless every `fast` command passed on HEAD's content: a passing run of all `fast` commands stores `fastKey` (the content key with the `fast` commands), and it must equal the key of HEAD's commit (`commitTree`); the reason names the verify line with `--only` for each `fast` command. Landings on the base keep today's rules | unit + e2e: unverified push refused with the verify line; after a fast run allowed; an edit after the run refused again; a full-run key also counts |
| 4 | `checks: ci` or `review: server`: when the prompt pushed to a PR branch or opened a PR, Stop sends the agent back once unless a PR watcher for that PR is running (Claude: `background_tasks`; pi: the `watch_pr` tool's watcher) or has reported a final event (`merged`, `closed`, `ready`, `blocked`) for the current head, read from the state file the watcher writes on exit (`{pr, head, event}`) | e2e: no watcher → one send-back naming the watcher command; watcher running → none; terminal event for head → none; for an older head → send-back |
| 5 | `review: server`: `gh pr create`/`glab mr create` and a push to a PR branch need no reviewer `Yes`; a push to the base, a local merge into it and a PR merge keep today's rules | unit tests of the review gate under each mode |
| 6 | `review: server`: the watcher's `ready` additionally needs, on the head commit, a submitted review by someone other than the PR author, or a successful check named `reviewCheck`; otherwise it keeps waiting and its timeout ends in `blocked: no-review` | unit tests of `decide` with fixtures; watcher e2e with a fake `gh` |
| 7 | `checks: ci` with `review: local`: PR creation and pushes to a PR branch need no `Yes`; a landing on the base needs a `Yes` as today; the watcher emits `review-due` once per head when every check passed and the head has no kit `Yes`, and `ready` only when it has one | unit tests of the gate and of `decide` |
| 8 | Under `checks: ci` the reviewer dispatch check (0.44.0) asks for the `fast` commands instead of every command | unit + e2e |
| 9 | kit-init finds CI that runs on pull requests (a GitHub workflow with a `pull_request` or `pull_request_target` trigger, a `.gitlab-ci.yml` whose rules name merge requests) and its dry run proposes `"checks": "ci"` and a `fast` list (commands whose text names lint, typecheck, type-check, tsc, format, prettier, eslint, ruff, mypy or clippy); it never writes `review: server` and prints how to enable it | init tests on fixture projects |
| 10 | Skills and docs describe the modes in both editions: requesting-code-review, finish (pi: prompts/finish.md), git-workflow, verification-before-completion and ci-quality-gates; README, ARCHITECTURE(.ru), GETTING-STARTED(.ru), CHANGELOG 0.45.0 | lint-skills text rows; reviewer reads docs against code; release check |
| 11 | Everything else is unchanged in every mode: the blocks on irreversible and secret-leaking calls, `--force`, `--no-verify`, the question before any merge, the 0.44.0 waiver and its question; the existing suites pass without edited expectations, except rows a criterion here changes, named in their commit | full verify in both repos |

## Scope

**In scope:**
- Config keys and their resolution in both editions.
- Verify gate (Stop and the push check), review gate (landing rules per mode), the watch requirement at Stop, the reviewer dispatch check under `checks: ci`.
- PR watcher: the review condition, `review-due`, `blocked: no-review`, the exit state file; pi's `watch_pr` tool the same.
- kit-init detection and proposal.
- Skill texts, docs, CHANGELOG, version 0.45.0, FRAMEWORK-SOURCES section.

**Out of scope:**
- Auto-merge, git hooks for any stack, hook latency, user guides (later tasks).
- GitLab for the watcher's review condition (GitLab keeps `glab ci status --live`; the push gate and Stop requirement still apply there).
- Detecting a server reviewer automatically.
- The 0.44.0 follow-ups (worktree carry and the rest).

## Decisions

1. Two independent keys in `guard.json`, default `local` (strict); kit-init proposes, the user confirms (user, 2026-11-30).
2. `checks: ci`: no verify at Stop; `fast` must pass before a push (user, 2026-11-30).
3. `review: server`: the agent always waits for CI and the review after opening or pushing to a PR (user, 2026-11-30).
4. One task for both modes (user, 2026-12-01).
5. A server review is a submitted review by a non-author on the head, or a successful check named in `reviewCheck` (user, 2026-12-01).
6. **Assumed:** under `checks: ci` the wait for CI after a push is mandatory even with `review: local`.
7. **Assumed:** the `review-due` event for `checks: ci` + `review: local`.
8. **Assumed:** `fastKey` is a key of its own, beside `verifiedKey`; a full green run also sets it.
9. **Assumed:** pi keeps its style: where Claude refuses, pi asks.

## Design

- **Config** (`lib/patterns.ts` GuardConfig + scope loading; `lib/commands.ts` VerifyConfig): `checks`, `review`, `reviewCheck`; `fast`. A resolver returns `{ checks, review, reviewCheck, problems }` and `{ fast, problems }`.
- **Verify state** (`lib/hooks.ts`, pi `extensions/verify.ts`): `fastKey` set by a passing run that covered every `fast` command (verify script with `--only` pairs or exact runs), cleared like `verifiedKey`. `fastAt(where, sha)` mirrors `verifiedAt` (0.44.0) with `fastKey`.
- **Push gate** (`lib/reviews.ts` or a sibling `checkPush`): for the landing kinds `push` (own branch / PR branch) and `pr` under `checks: ci`, compare `fastAt`; reuse the landing parser (`allLandings`).
- **Review gate**: `uncovered`'s callers skip the Yes requirement for `pr` and PR-branch pushes when `review: server`, or when `checks: ci` with `review: local`; base landings unchanged.
- **Stop watch requirement**: the PR feedback gate's `prTouched` list names the PRs; the watcher writes `<state>/pr-watch/<sha1(repo)>-<pr>.json` on exit; Stop compares with the current head (`gh` is already called there; else `git rev-parse` of the branch).
- **Watcher** (`lib/pr-watch.ts` `decide`): the state gains `reviews` (author, commit, state) and the head's checks by name; options gain `review` and `reviewCheck`; new event `review-due`; reason `no-review`.
- **kit-init** (`lib/init.ts`, `lib/ci.ts`): `prTriggered(files)` and `fastCandidates(commands)`; the plan item writes guard.json keys and verify.json `fast` as a dry run first.

## Rollout

None: a plugin release; projects without the keys behave exactly as 0.44.0.

## Risks and open questions

- A project sets `checks: ci` without CI really running on PRs → unchecked code reaches the PR. Mitigation: kit-init proposes the mode only when it finds PR-triggered CI, and the mandatory watch reports `blocked: no-checks` when no check appears.
- A server reviewer that only comments (no review, no check) never counts → the watcher ends in `blocked: no-review`; the user can name a check or answer.
- `fastKey` tracks content, so a `fast` list that misses a fast-failing check (e.g. lint) lets it fail only in CI → acceptable: the CI is the authority in this mode.

## Follow-ups

- Auto-merge (CI workflow template with refusal reasons, guard change), on top of these modes.
- User guides (the approved task on `feat/user-guides`), renumbered when it starts.
- Git hooks for any stack (kit-init installs pre-commit with `fast`, pre-push).
- Hook latency (100–160 ms per call).
- GitLab review condition for the watcher.
- The 0.44.0 follow-ups (workspace docs/review-rounds/0.44.0/round3-findings.md).

## Plan

> Execute with the executing-plans skill. Only this section uses `- [ ]` checkboxes.

**Goal:** `checks: ci` and `review: server` modes in both editions: a `fast` tier before a push, no verify at Stop, a mandatory PR watch, PRs without a local Yes, and a watcher that waits for the server review.
**Architecture:** the mode rules live in shared, byte-identical libs (new `modes.ts`; `reviews.ts`, `pr-watch.ts`, `pr-feedback.ts`, `ci.ts`, `worktree.ts` as today) as pure decisions; each edition wires them (Claude `lib/hooks.ts` + `scripts/pr-watch.ts` + `lib/init.ts`; pi `extensions/guard.ts`, `extensions/verify.ts`, `extensions/pr-watch.ts`, `extensions/lib/init.ts`). The mandatory watch reads a record the watcher script writes per PR.
**Stack / constraints:** Node ≥ 22.18 running `.ts`, `node:test`, no new dependencies; shared libs stay byte-identical (`cmp`); files in English; no Co-Authored-By trailers; both editions to 0.45.0; modes are read from the session folder's guard config only (a workspace repository's own `checks`/`review` keys are ignored, documented).
**Verification:** in each repo `npm test`, `npm run typecheck`; `npm run validate` in src_claude; `node .github/release.ts check`.

### Review focus
1. A folder of repositories: modes from the session folder's config; the push gate checks the landing repository's pushed commit; watch records are per repository.
2. A push of a refspec other than HEAD (`git push origin feat/x`, `git push origin <sha>:refs/heads/x`): the `fast` check uses the pushed commit, not HEAD.
3. A watch record for an older head, of a dead pid, or of another PR doesn't satisfy the Stop requirement.
4. `review: server`: a review on an older commit, a review by the PR author, a `reviewCheck` that ended NEUTRAL or SKIPPED don't count.
5. `checks: ci` with no commands configured: the push gate requires nothing (as the verify gate) and says so once.

### Post-implementation
- `README.md` (both): the modes in the guard keys list, the verify gate, the review gate and the PR watcher sections.
- `docs/ARCHITECTURE.md` + `.ru.md` (both): the guard config keys, the verify gate (fast tier, Stop under `checks: ci`), the review gate per mode, the PR watcher (`review-due`, `no-review`, the record).
- `docs/GETTING-STARTED.md` + `.ru.md` (both): kit-init proposing the modes; a FAQ entry "the guard refuses a push: run the fast checks".
- `CHANGELOG.md` (both) 0.45.0; versions in `package.json`, `package-lock.json`, `.claude-plugin/plugin.json` (Claude), pi install pins.
- Workspace `docs/FRAMEWORK-SOURCES.ru.md` §11.59 with the decisions of 2026-11-30 and 2026-12-01.

### Task 1: shared mode resolution

**Files:** Create `lib/modes.ts` (= `extensions/lib/modes.ts`) · Test `tests/modes.test.ts` (both)
**Interfaces:** Produces `type ChecksMode = "local" | "ci"`, `type ReviewMode = "local" | "server"`, `resolveModes(raw: Record<string, unknown>): { checks: ChecksMode; review: ReviewMode; reviewCheck?: string; problems: string[] }`, `resolveFast(commands: string[], raw: unknown): { fast: string[]; problems: string[] }`, `fastCandidates(commands: string[]): string[]`

- [x] Write failing tests: `resolveModes({})` → `{ checks: "local", review: "local", problems: [] }`; `{ checks: "ci", review: "server", reviewCheck: "AI review" }` kept; `{ checks: "CI" }`, `{ review: true }` → `local` with one problem each naming the key; `reviewCheck` that isn't a non-empty string → dropped with a problem. `resolveFast(["npm test", "npm run lint"], ["npm run lint"])` → `["npm run lint"]`; `undefined` → every command, no problem; `["npm run x"]` → every command, problem naming `npm run x`. `fastCandidates(["npm test", "npm run lint", "pnpm typecheck", "npx tsc --noEmit", "npm run format:check", "cargo clippy", "ruff check .", "mypy src", "npm run type-check"])` → all but `npm test`. Stubs return `{ checks: "ci", review: "server", problems: [] }`, `{ fast: [], problems: [] }`, `[]`
- [x] Run `node --test tests/modes.test.ts` → FAIL on those assertions
- [x] Implement; `fastCandidates` matches the words lint, typecheck, type-check, tsc, format, prettier, eslint, ruff, mypy, clippy (case-insensitive, word boundaries)
- [x] Run → PASS in both repos; `cmp` the copies; commit `feat(modes): resolve the gate modes and the fast tier`

### Task 2: config wiring

**Files:** Modify `lib/patterns.ts` (GuardConfig: `checks?`, `review?`, `reviewCheck?`), `lib/hooks.ts` (`loadGuardConfig` → `modes`), `lib/commands.ts` (VerifyConfig `fast?: unknown`; `resolveVerifyCommands` returns `fast`) · pi: `extensions/lib/patterns.ts`, `extensions/guard.ts` `loadConfig`, `extensions/lib/commands.ts` · Test `tests/hooks.test.ts`, `tests/commands.test.ts` / pi `tests/extensions.test.ts`, `tests/commands.test.ts`
**Interfaces:** Consumes Task 1 · Produces `resolveVerifyCommands(dir, opts) → { commands, fast, … }` and a guard config carrying `checks`, `review`, `reviewCheck`

- [x] Write failing tests: a guard.json `{"checks":"ci","review":"server","reviewCheck":"AI review"}` loads those values; `{"checks":"x"}` loads `local` and the hook's warning names `checks`; a verify.json with `fast` returns it, without it `fast` equals `commands`
- [x] Run → FAIL; implement (warnings join the existing guard warnings); run → PASS, full suites; commit `feat(config): read the gate modes and the fast list`

### Task 3: PR state and the watcher's review condition

**Files:** Modify `lib/pr-feedback.ts` (query: `reviews` nodes gain `commit { oid }`; `PrState.reviews: Array<{ author: string | null; commit: string | null; state: string }>`, `PrState.checkRuns: Array<{ name: string; conclusion: string | null }>` from the head's rollup contexts), `lib/pr-watch.ts` (`EventName` + `"review-due"`; `decide` ctx gains `modes?: { checks: ChecksMode; review: ReviewMode; reviewCheck?: string; yesOnHead?: boolean }`; `WatchRecord`, `writeWatchRecord`, `readWatchRecord`, `watchSettled`) — both shared · Test `tests/pr-feedback.test.ts`, `tests/pr-watch.test.ts` (both)
**Interfaces:** Produces `interface WatchRecord { pr: number; head: string; event?: EventName; pid: number; at: number }`; `writeWatchRecord(repoDir: string, rec: WatchRecord, root?: string): void` and `readWatchRecord(repoDir: string, pr: number, root?: string): WatchRecord | undefined` at `<root ?? tmpdir()/eng-kit/pr-watch>/<sha1(git common dir)>-<pr>.json`; `watchSettled(rec: WatchRecord | undefined, head: string, alive: (pid: number) => boolean): boolean`

- [x] Write failing tests for `decide` with `modes.review: "server"`: settled checks, no review → `null` (waits); a review by another login on the head → `ready`; the same review on an older commit, or by the PR author, → `null`; a check named `reviewCheck` with conclusion `SUCCESS` → `ready`, `NEUTRAL`/`SKIPPED` → `null`. With `checks: "ci", review: "local"`: settled, `yesOnHead: false` → `review-due` once per head (acked → `null`), `yesOnHead: true` → `ready`. Without `modes` → today's behaviour (existing rows). The watch loop's timeout with `review: server` and no review → `blocked` reason `no-review`. Record tests: write then read; `watchSettled` true for a final event on the head, true for a live pid with no event, false for an older head, a dead pid with no event, or no record. `collectPrState` fixture: reviews and check runs parsed from a GraphQL payload
- [x] Run → FAIL on those; implement; run → PASS in both repos; `cmp` copies; commit `feat(pr-watch): wait for a server review and write a watch record`

### Task 4: watcher scripts read the modes

**Files:** Modify `scripts/pr-watch.ts` (both): read the modes from the edition's guard file (`.claude/guard.json` / `.pi/guard.json`, via `resolveModes`), `yesOnHead` from the review records (`readReviews`, a record for the head with verdict `Yes`), write a record at start (`pid`, no event) and at exit (`event`) · pi `extensions/pr-watch.ts` unchanged except passing nothing new · Test `tests/pr-watch.test.ts` (the script e2e with a fake `gh`)
**Interfaces:** Consumes Task 3

- [x] Write failing e2e: a fake `gh` returning settled checks and no review, a guard.json with `review: server`, a short timeout → the script prints `blocked` with `no-review` and leaves a record with that event for the head; with a review on the head → `ready`
- [x] Run → FAIL; implement; run → PASS, full suites; commit `feat(pr-watch): read the gate modes in the watcher script`

### Task 5: review gate per mode and the fast push gate (shared)

**Files:** Modify `lib/reviews.ts` (= pi copy): `ReviewGateOptions.prWithoutYes?: boolean` (landings of kind `pr` and pushes to a PR branch skip the Yes check); new `checkFastLanding(command: string, cwd: string, projectDir: string, options: { fastAt: VerifiedAt; verifyLine: string; workspace?: boolean; powershell?: boolean }): GuardDecision | undefined` · Test `tests/reviews.test.ts` (both)
**Interfaces:** Consumes `VerifiedAt` (0.44.0) · Produces the two above

- [x] Write failing tests: with `prWithoutYes`, `gh pr create --fill` and `git push origin feat/a` to a branch with an open PR → no decision; `git push origin feat/a:main` → today's block. `checkFastLanding` with `fastAt` false-y: `git push -u origin feat/a`, `gh pr create --fill`, `git push origin <other-branch>` and `git push origin <sha>:refs/heads/x` → block naming the verify line, and the `fastAt` call receives the pushed commit (the refspec's source, else HEAD; `gh pr create --head x` → `x`); `fastAt` true → none; a command with no push or PR → none; `git push --delete origin x` → none
- [x] Run → FAIL; implement on top of `allLandings` and the `targets` parsing; run → PASS in both; `cmp`; commit `feat(review-gate): PRs without a local Yes per mode; a fast push gate`

### Task 6: Claude wiring

**Files:** Modify `lib/hooks.ts`, `lib/state.ts` (`fastKey?`) · Test `tests/hooks.test.ts`
**Interfaces:** Consumes Tasks 1–5

- [x] Write failing e2e: (a) `checks: ci`: an Edit then Stop → no send-back (and no verify notice); `checks: local` → today's send-back. (b) `checks: ci` + verify.json `fast: ["npm run lint"]`: `git push -u origin feat/a` before any run → deny naming `--only 'npm run lint'`; after a verify run of `npm run lint` (PreToolUse/PostToolUse with a run record) → allowed; an Edit and commit after it → deny again; a full run → allowed. (c) `checks: ci`, a PR pushed this prompt (prTouched) and a fake `gh` showing PR 7 at head H: Stop with no record → one send-back naming the watcher command; a record `{pr: 7, head: H, event: "ready"}` → none; `{head: older}` → send-back; a live-pid record → none. (d) `review: server`: `gh pr create` without a Yes → allowed; `git push origin feat/a:main` → deny. (e) `checks: ci`: a reviewer dispatch owes only the `fast` commands. (f) a folder of repositories with `checks: ci` in the folder's guard.json and `checks: local` in repository a's: `cd a && git push -u origin feat/x` is judged by the folder's mode against a's pushed commit, and a's watch record is the one read. (g) `checks: ci` with no commands configured: the push passes, and one notice says no fast checks are configured
- [x] Run → FAIL; implement: `fastKey` stored beside `verifiedKey` when a passing run covers every `fast` command (`keyed`-style, commands = fast); `fastAt` = `verifiedAt` with `fastKey` and the fast list; Stop's verify send-back and notices skipped under `checks: ci`; `checkFastLanding` after `checkReview` under `checks: ci`; `prWithoutYes` = `review === "server" || checks === "ci"`; the watch requirement inside `prFeedbackGate` (same `gh` state; `readWatchRecord` + `watchSettled`, `alive` = `process.kill(pid, 0)`); dispatch owes `fast` under `checks: ci`
- [x] Run `npm test`, `npm run typecheck`, `npm run validate` → PASS; commit `feat(hooks): wire the gate modes`

### Task 7: pi wiring

**Files:** Modify `extensions/verify.ts` (`fastKey`, `verifyState.fastAt`; `agent_end` follow-up skipped under `checks: ci`; the watch requirement at `agent_end` beside the PR feedback follow-up), `extensions/lib/verify-state.ts`, `extensions/guard.ts` (`checkFastLanding` as a confirm under `checks: ci`; `prWithoutYes`; dispatch owes `fast`) · Test `tests/extensions.test.ts`
**Interfaces:** Consumes Tasks 1–5

- [x] Write failing tests mirroring Task 6 (a)–(e) with pi's forms: a confirm (blocked without a UI) where Claude denies; the follow-up message at `agent_end` instead of a Stop send-back
- [x] Run → FAIL; implement; run `npm test`, `npm run typecheck` → PASS; commit `feat(guard): wire the gate modes`

### Task 8: kit-init

**Files:** Modify `lib/ci.ts` (shared: `prTriggered(cwd: string): string[]`), `lib/init.ts` (Claude) and `extensions/lib/init.ts` (pi) · Test `tests/init.test.ts` (both), `tests/ci.test.ts` if present else `tests/init.test.ts`
**Interfaces:** Consumes Task 1 `fastCandidates`

- [x] Write failing tests: `prTriggered` finds `.github/workflows/ci.yml` with `on: pull_request` (also `on: [push, pull_request]`, `pull_request_target`, and the mapping form), `.gitlab-ci.yml` with `merge_request_event`; ignores a workflow with only `push`. `planInit` on a project with such CI and package scripts `test`, `lint`, `typecheck`: the guard.json item proposes `"checks": "ci"` (no `review`), the verify.json item proposes `"fast": ["npm run lint", "npm run typecheck"]`, and the plan text says how to enable `review: server`; without PR-triggered CI → neither key; an existing guard.json with `checks` → left as is
- [x] Run → FAIL; implement; run → PASS in both; `cmp ci.ts`; commit `feat(init): propose checks: ci and a fast list when CI runs on PRs`

### Task 9: skills

**Files:** Modify (both editions) `skills/requesting-code-review/SKILL.md` (+ `references/review-gate.md`), `skills/finish/SKILL.md` / pi `prompts/finish.md`, `skills/git-workflow/SKILL.md` (+ `references/pr-watch.md`), `skills/verification-before-completion/SKILL.md`, `skills/ci-quality-gates/SKILL.md` · Test `tests/lint-skills.test.ts` (both)

- [x] Write failing lint rows: requesting-code-review names `review: server`; git-workflow names the mandatory watch and `review-due`; verification-before-completion names `checks: ci` (local fast checks, CI is the authority, done = CI green); ci-quality-gates names `fast` and `checks: ci`
- [x] Run → FAIL; edit within the 800-word budgets (detail goes to references); run lint and full suites → PASS; commit `docs(skills): describe the gate modes`

### Task 10: docs and release prep

**Files:** the docs in Post-implementation (both), versions, CHANGELOG · Test `tests/release.test.ts` via `node .github/release.ts check`

- [x] Bump to 0.45.0; run the release check → FAIL until CHANGELOG has `## 0.45.0`
- [x] Write CHANGELOG and every doc in Post-implementation; FRAMEWORK-SOURCES §11.59 (workspace, separate call, absolute path)
- [x] Run full verify (both), `npm run validate`, release check → PASS; commit `docs: describe the gate modes` and `chore(release): 0.45.0`

## Progress

- Baseline (2026-12-01): full kit verify, 6/6 PASS.
- Drift: none (plan written at this HEAD). Pre-flight: the Interfaces of Tasks 1–8 agree.
- Task 1: complete (pi 762c19d..6bec5be; modes.test.ts 6/6 in both; verify --only typecheck and test of both editions → PASS)
- Ruling: the fast list comes from a new `resolveFastCommands(cwd, commands)` beside `resolveVerifyCommands`, which keeps its result shape — existing tests compare that result with deepEqual — cost if wrong: one more call at each use.
- Ruling: pi reads `checks`/`review`/`reviewCheck` only in a trusted project (else `local`), as it does `allow` and `reviewGate` — the modes loosen the gates — cost if wrong: an untrusted project keeps the strict gates.
- Note: an invalid mode is reported on every guard call, as invalid regexes in the same file already are.
- Task 2: complete (pi 8b70116..37c12e3; verify --only typecheck and test of both editions → PASS)
- Ruling: `PrState.author`, `reviews` and `checkRuns` are optional fields, filled by `collectPrState`, so the many existing state fixtures stay as they are — cost if wrong: none; absent means no review and no check.
- Note: the watcher tests are byte-identical across editions except the import path, so they were ported by that one substitution (checked against the previous versions).
- Task 3: complete (pi 320f2ae..6a746c3; pr-watch + pr-feedback tests 66/66 in both; verify --only typecheck and test of both editions → PASS)
- Ruling: the watcher script reads the modes from the guard.json of the folder of repositories it sits in when that folder has one, else from the repository (`projectModes`) — it knows only `--repo`, and modes are the session folder's — cost if wrong: a workspace whose session folder has no guard.json while the repository has one uses the repository's.
- Ruling: `watch()` asks `yesFor(head)` on each poll instead of taking one `yesOnHead`, since the head can move during a watch; a waiver (`Waived`) on the head settles the local review too.
- Task 4: complete (pi 7168356..aed3506; pr-watch tests 68/68 Claude, 73 with the tool tests in pi; verify --only typecheck and test of both editions → PASS)
- Ruling: `checkFastLanding` treats a `cannot` result (no commands, no fingerprint) as nothing to check, so the push passes; the hooks tell the user once (Task 6/7) — cost if wrong: under `checks: ci` without commands nothing is checked locally, which is the verify gate's rule too.
- Ruling: `git push --all`/`--mirror`-style pushes are checked by HEAD only — cost if wrong: another branch pushed alongside isn't fast-checked (CI still runs).
- Note: the first draft of the new test computed its expected commit from the command text and failed for the wrong reason; fixed to explicit pairs before the implementation passed.
- Task 5: complete (pi 00af1aa..f86b1c4; reviews.test.ts 141/141 in pi; verify --only typecheck and test of both editions → PASS)
- Task 6: complete in eng-kit (b8187ba..ee521ef; Claude wiring, recorded in eng-kit's task file with its rulings)
- Ruling: `checkFastLanding` takes `verifyLine` as a phrase, as `checkReviewDispatch` does (shared lib + the Claude hook, eng-kit ef679fa), so pi can name the run_verification tool — cost if wrong: none; the Claude text is unchanged.
- Ruling: pi shares `verifyState.owed(commands)` (the commands not green since the last counted edit), so under `checks: ci` the reviewer dispatch owes only the fast commands not yet passed; under `local` it keeps owing every command, as before — cost if wrong: none.
- Ruling: a passing check while the edits are verified still keys the fast tier in pi (`keyFast` beside `markGreen`), as Claude does in `creditCall` — a push right after a lint run passes.
- Note: in pi the no-commands notice is a UI note once per session (`fastNoted`), the fast gate is a confirm (blocked without a UI), and the watch requirement names the watch_pr tool.
- Task 7: complete (pi a832d84..0063a27, eng-kit 153b005..ef679fa; 7 new pi tests and the shared phrase assertion seen failing first; kit verify from the workspace root: typecheck and test of src, src_claude, src_jig → PASS)
- Ruling: kit-init leaves an existing guard.json or verify.json as it is (it never rewrites them; only settings.json is merged) and names the key to add in the plan line instead — cost if wrong: the user adds one line by hand.
- Ruling: the proposed `fast` list keeps the verification commands' order (`npm run typecheck`, `npm run lint`), as `resolveFast` does, not the order the plan step wrote; it is omitted when the candidates are all or none of the commands (every command then counts as fast anyway).
- Task 8: complete (eng-kit 57ab4a8..dd8aaf2, pi 25cd385..a692e2e; the two new init tests seen failing first against a `prTriggered` stub in both; init tests 22/22 Claude, 19/19 pi; kit verify from the workspace root → PASS)
- Ruling: the PR body template moved from git-workflow's SKILL.md to `references/pr-body.md` (linked from option 2), and requesting-code-review drops a sentence its gate reference already states (a round can't skip a reviewed commit; a rewritten history restarts from the merge-base), so both skills stay within 800 words with the modes added — cost if wrong: an agent writing a PR body has to open the reference.
- Ruling: under `review: server` alone (`checks: local`) the skills say the PR waits for the full checks, not the fast ones; only `checks: ci` narrows the local run.
- Note: the lint rows were written after the skill edits in this task; RED was proven by stashing the edited skills and running the new rows against the previous texts (both editions: FAIL on `review: server`).
- Task 9: complete (eng-kit 3b4b82b..ea31a02, pi d2ecc54..b349107; kit verify from the workspace root → PASS; plugin validate passed; word counts ≤ 800)
- Ruling (made in the plan's Interfaces, recorded here): criterion 4's "a PR watcher for that PR is running" is read from the watch record (its pid alive, its head current) in both editions, not from Stop's `background_tasks` — a record names the PR and head, the task list only commands — cost if wrong: none known; a watcher killed without a final record has a dead pid and counts as not running.
- Note: the watcher's "no state file" sentences in ARCHITECTURE (both languages, both editions) were stale with the watch record and now say acks need none; "not covered: waiting for approval" now excludes `review: server`.
- Task 10: complete (eng-kit 18af57a..70b77f1, pi fa7aab1..5f0b1be; release check FAIL before the CHANGELOG entry, then "release metadata ok: 0.45.0" in both; npm run validate passed; kit verify from the workspace root → PASS; FRAMEWORK-SOURCES §11.59 written in the workspace)
