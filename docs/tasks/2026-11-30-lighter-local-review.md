# Fewer, later local review rounds

Status: design approved (2026-12-01)
<!-- draft → design approved (YYYY-MM-DD) → plan approved (YYYY-MM-DD) → in progress. Lives only on its work branch at docs/tasks/YYYY-MM-DD-<slug>.md: when the work is finished, what lasts moves to docs/ and this file is deleted. -->
Base: 98e6ce6
Links: workspace study of fortune-os gates (2026-11-30); FRAMEWORK-SOURCES section to be added

<!-- One file per piece of work, standing in for a tracker issue: the sections before Plan are its description. Each section answers one question and never repeats another. Keep every heading; write "None" instead of deleting a section. -->

<details><summary>Original request</summary>

да, я бы хотел взять лучшее и где то ослабить локальные проверки на подобие fortune os, щас часто вызывается у нас verify это очень много времени, много циклов ревью локальных, CI у нас пока нет, но я бы хотел чтоб у нас была развилка если есть CI и отдельный ревьюер, то мы ведем себя как fortune-os если же этого нет и работа локальная тогда ревью есть и как у fortune в плане того что ревью после тестов и тд.
автомерж я бы забрал тоже, и вот про хуки клод кода, мне кажется у них проще изза этого быстрее работает.
гит хуки я бы у них взял концепцию, только у нас видишь стеки могут быть разные.

</details>

## Intent

A user working without CI gets one local review per branch, run only on verified code, capped at two rounds before they decide, so the review gate stops costing many reviewer runs per task while still guarding every landing.

## Context

Today executing-plans dispatches a reviewer after every plan task (up to 3 rounds each) and again for the whole branch until `Yes`; a review of unverified edits is recorded as `Inconclusive`, wasting a round; any change after `Yes`, a conflict-free rebase included, needs a new review (`skills/requesting-code-review/references/review-gate.md`). The only waiver is `"reviewGate": false`, which turns the gate off entirely. fortune-os reviews once per PR revision, only after its `Code gate` (build, typecheck, unit tests) is green.

## Success criteria

| # | Criterion (observable, testable) | How it is verified |
|---|---|---|
| 1 | executing-plans dispatches no reviewer per plan task, in both modes (inline and subagent-per-task); the whole branch is reviewed once at Finish. The "after 3 rounds" per-task loop is gone | skill text test (no per-task reviewer step; linter passes) in both editions; eval `review-once-per-branch` (with kit: no reviewer dispatch before the last task's commit) |
| 2 | Dispatching the kit reviewer while the workspace has unverified edits is refused before the run starts, with a reason naming the owed commands and the verify script line; a dispatch on verified content (or a clean tree whose content key is verified) proceeds | unit tests on the decision function; Claude hook e2e (PreToolUse `Agent`, `subagent_type` `reviewer` / `eng-kit:reviewer`); pi extension test on the subagent tool call |
| 3 | Dispatching a third review round on a chain that has two rounds without `Yes` (`roundNumber` ≥ 3) asks the user; rounds 1–2 don't ask; a `Yes` resets the count | unit tests; Claude hook e2e (decision `ask`); pi extension test (confirm) |
| 4 | When the user's own prompt is the `waive-review` command, the hook records a `Waived` verdict for the current HEAD (in a folder of repositories, for each repository's HEAD); the landing gate accepts `Waived` like `Yes` for that exact commit only; text an agent writes (tool input, a subagent report, a file) never records one | unit tests (record, landing accepted, next commit not covered); hook e2e via UserPromptSubmit; a test that a reviewer report containing the command records nothing |
| 5 | The landing gate accepts a `Yes` recorded for commit A on commit B when B's own change against its merge-base with the remote base equals A's against A's merge-base (same paths, same content changes, same binary blobs); any difference, a changed neighbouring context line included, needs a new review. The carry also needs B's content verified (the verify gate's content key equals B's tree), so the rebased result is tested before it lands. The carried record names A | git-fixture tests: conflict-free rebase onto a moved base, verified, lands; the same rebase unverified is denied with the owed commands; rebase where the base changed a context line is denied; an amend that changes content is denied |
| 6 | requesting-code-review and receiving-code-review say: review only on verified code, at most two rounds, then stop and offer the user ship (`waive-review`), fix without a round (then `waive-review`), or another round | skill text test; linter word budgets pass |
| 7 | README, docs/ARCHITECTURE(.ru), GETTING-STARTED(.ru), WALKTHROUGH(.ru), review-gate reference and CHANGELOG 0.44.0 describe the new rules in both editions | reviewer reads docs against code; release check passes in CI |
| 8 | Every other gate behaviour is unchanged: the existing test suites of both editions pass without edited expectations, except rows this task's criteria change, each named in the commit that changes it | `node <kit>/scripts/verify.ts` in both repos; changed test rows listed in commit bodies |

## Scope

**In scope:**
- executing-plans, requesting-code-review, receiving-code-review text in both editions.
- Reviewer-dispatch check (unverified edits, round cap) in the Claude hooks and the pi extension.
- `waive-review` command (Claude: plugin command / project-install skill; pi: extension command) and the `Waived` verdict.
- Verdict carry across a conflict-free rebase in the shared review gate code.
- Docs and CHANGELOG of both editions; the private FRAMEWORK-SOURCES section in the workspace.

**Out of scope:**
- The `checks: ci` / `review: server` modes, the `fast` tier, CI-green as the review precondition, the watcher's review condition (follow-up task).
- Git hooks, auto-merge, hook latency.
- Any change to the guard's blocks for irreversible or secret-leaking calls, or to "every merge asks".

## Decisions

1. Split from the gate-modes design at the seam the user's current setup needs first (no CI yet): this task lightens local review; the CI/server modes follow (user, 2026-11-30).
2. No per-task review; one branch review at Finish (user, 2026-11-30).
3. Review only on verified code, enforced before the reviewer runs rather than by an `Inconclusive` afterwards (user, 2026-11-30).
4. At most two rounds; the third asks the user, who chooses ship, fix without a round, or another round (user, 2026-11-30). The cap counts from the last `Yes`, as `roundNumber` does.
5. A `Yes` carries across a conflict-free rebase only when the branch's own change is identical, which relaxes the 2026-10-01 exact-commit rule for that case only (user, 2026-11-30).
6. **Assumed:** the waiver is a one-commit user command, not a config key, so the agent can't produce it and it never outlives the commit it covers.
7. **Assumed:** pi keeps its native style: where Claude denies, pi blocks; where Claude asks, pi confirms, as its review gate already does.

## Design

- **Reviewer-dispatch check** (shared `lib/reviews.ts`, new pure function `checkReviewDispatch`): input = verified state of the workspace (from the verify gate's state and content key), the chain for HEAD (`reviewChain`), and whether the dispatch is the kit reviewer. Output = deny (unverified, reason lists owed commands), ask (round ≥ 3), or none. Claude: `hooks.json` PreToolUse matcher gains `Agent`; `lib/hooks.ts` calls the check only for `subagent_type` `reviewer`/`eng-kit:reviewer`. pi: the same call in its subagent tool_call handler.
- **Waiver:** UserPromptSubmit sees the prompt text; when it is exactly the `waive-review` command (namespaced or bare, any surrounding whitespace), it calls `recordVerdict(..., "Waived", ...)` for HEAD. `Verdict` gains `Waived`; `checkReview` treats it as `Yes` for the landing; `roundNumber` treats it as closing the chain. The reviewer's lines can't produce `Waived` (`parseReview` keeps its four values).
- **Rebase carry:** in `checkReview`, when no verdict covers the landed commit B, find the newest `Yes` record A whose change identity equals B's. Change identity = `git diff --no-color --no-ext-diff --binary -U1 <merge-base>..<sha>` with hunk line numbers stripped, plus the path list. The carried verdict is recorded for B with `carriedFrom: A`, so review-log shows it.
- **Skills:** executing-plans loses steps 3–4 of the per-task loop; Finish keeps the single branch review. requesting-code-review gains the "verified first, two rounds, then ask" rule and points to `waive-review`.

## Rollout

None: a plugin release. Existing review records stay valid; `Waived` and `carriedFrom` are additive fields older hooks ignore.

## Risks and open questions

- An Agent PreToolUse adds one hook call per subagent dispatch (~100 ms) → acceptable; Agent calls are rare.
- Rebase carry misses a semantic conflict (base changed code the branch calls, no textual overlap) → accepted by the user as the cost of fewer rounds; criterion 5 makes the checks run on the rebased content before it lands, which catches conflicts the tests cover.
- A reviewer dispatched under another `subagent_type` bypasses the dispatch check → same as today's gate: only the kit reviewer's verdict counts, so such a review lands nothing.

## Follow-ups

- Gate modes: `checks: "local" | "ci"` and `review: "local" | "server"` in guard.json, a `fast` tier in verify.json, no Stop verify and fast-before-push under `checks: ci`, PR without local `Yes` and a mandatory PR watch under `review: server` (the watcher waits for a non-author review on the head), CI green as the review precondition under `checks: ci` + `review: local`, kit-init detection and proposal.
- User guides (the approved task on `feat/user-guides`), renumbered when it starts.
- Git hooks for any stack: kit-init installs pre-commit (fast tier) and pre-push, joining husky, lefthook or pre-commit when present.
- Auto-merge: a CI workflow template with refusal reasons (approval on the current SHA, required checks green, no changes requested, head unchanged) and the matching guard change; needs the CI modes.
- Hook latency: measured 100–160 ms per call (node start ~40 ms); trim matchers and module loading.

## Plan

None yet

## Progress

None yet
