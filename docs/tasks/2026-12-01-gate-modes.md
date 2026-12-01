# Gate modes for projects with CI and a server reviewer

Status: design approved (2026-12-01)
<!-- draft → design approved (YYYY-MM-DD) → plan approved (YYYY-MM-DD) → in progress. Lives only on its work branch at docs/tasks/YYYY-MM-DD-<slug>.md: when the work is finished, what lasts moves to docs/ and this file is deleted. -->
Base: 7e01724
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

None yet

## Progress

None yet
