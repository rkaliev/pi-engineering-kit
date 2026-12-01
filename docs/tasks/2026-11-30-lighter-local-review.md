# Fewer, later local review rounds

Status: in progress
<!-- draft → design approved (YYYY-MM-DD) → plan approved (YYYY-MM-DD) → in progress. Lives only on its work branch at docs/tasks/YYYY-MM-DD-<slug>.md: when the work is finished, what lasts moves to docs/ and this file is deleted. -->
Base: 3ad05ee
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
- Eval `review-once-per-branch` (no reviewer before the branch is done): needs an eval sandbox where Bash can write and commit; the Linux container makes Bash read-only and macOS can't run git there.

## Plan

> Execute with the executing-plans skill. Only this section uses `- [ ]` checkboxes.

**Goal:** one branch review, only on verified code, two rounds before the user decides, a user-only waiver and a `Yes` carried across a conflict-free rebase, in both editions.
**Architecture:** the rules live in the shared `reviews.ts` (byte-identical in `src_claude/lib/` and `src/extensions/lib/`) as pure decisions plus record helpers; each edition only wires them: Claude through `lib/hooks.ts` (PreToolUse `Agent`, UserPromptSubmit) and a user-only skill, pi through `extensions/guard.ts` (`tool_call` on `subagent`, `registerCommand`). Skills change text only.
**Stack / constraints:** Node ≥ 22.18 running `.ts` directly, `node:test`; no new dependencies; files the agent writes in English; no Co-Authored-By trailers in commits; both editions go to 0.44.0; shared libs stay byte-identical (the private workspace `tools/compare-editions.mts` reports drift).
**Verification:** in each repo `npm test` and `npm run typecheck`; in `src_claude` also `npm run validate`; the kit verify script runs them.

### Review focus
1. A folder of repositories: the waiver records each repository's HEAD that is ahead of its remote base; the round count and the carry use the landing (or dispatching) repository's records.
2. A background reviewer (`run_in_background: true`) and a parallel set from one prompt: the dispatch check applies to each; parallel reviewers of one prompt count as one round (same `promptId`).
3. The change identity with binary files, renames and mode changes: `--binary --no-renames --full-index`, so a rename or a mode change after the `Yes` is a different change.
4. A prompt that merely mentions the waiver command (`please run /eng-kit:waive-review`), and a subagent or tool output containing it, record nothing.
5. A carry when HEAD moved by a rebase but the session never ran the checks on it: refused with the owed commands.

### Post-implementation
- `README.md` (both): review gate section, the new command, round cap, carry; Claude also the hooks list (`Agent` in PreToolUse).
- `docs/ARCHITECTURE.md` and `.ru.md` (both): review gate chapter, the new dispatch check and waiver record.
- `docs/GETTING-STARTED(.ru).md`, `docs/WALKTHROUGH(.ru).md` (both): the finish flow loses per-task reviews and gains "after round 2 you decide".
- `skills/requesting-code-review/references/review-gate.md` (both): `Waived`, carry, round cap (Task 6).
- `CHANGELOG.md` (both): 0.44.0 entry; versions in `package.json`, `.claude-plugin/plugin.json` (Claude) and the pi install pins the release check reads.
- Private workspace `docs/FRAMEWORK-SOURCES.ru.md`: new §11 section with the fortune-os comparison and the user rulings of 2026-11-30.

### Task 1: `Waived` verdict and the waiver record

**Files:** Modify `lib/reviews.ts` (Claude) = `extensions/lib/reviews.ts` (pi) · `scripts/review-log.ts` (both) · Test `tests/reviews.test.ts` (both)
**Interfaces:** Produces `type Verdict = "Yes" | "With fixes" | "No" | "Inconclusive" | "Waived"` and `waiveReview(projectDir: string, ids: { promptId: string; run: string }, root?: string): { waived: Array<{ dir: string; sha: string }>; problems: string[] }`

- [x] Write failing tests in `tests/reviews.test.ts`: `waived HEAD lands` (fixture repo with a branch ahead of `origin/main`; `waiveReview` then `checkReview("git push origin HEAD:main", …)` → no block); `waiver covers only that commit` (new commit after the waiver → block naming the new SHA); `reviewer text never yields Waived` (`parseReview` of a report with `Ready to merge: Waived` → `undefined` or `Inconclusive`, never `Waived`); `Waived closes the round count` (`roundNumber([{verdict:"Waived"}, {verdict:"No"}])` → 1); `a branch level with its remote base waives nothing` (`waived: []`, one problem). Stub `waiveReview` returning `{ waived: [], problems: [] }`
- [x] Run `node --test tests/reviews.test.ts` → expect FAIL on the assertions above
- [x] Implement: `Waived` in `Verdict` and `RANK` (rank 0, same as Yes); `uncovered` accepts `Waived` as it accepts `Yes`; `roundNumber` treats `Waived` as `Yes`; `waiveReview` records `Waived` with `base` = merge-base of HEAD and the anchor ref, for the session repository, or in a folder of repositories for each repository (`projectRepos`) whose HEAD isn't on its anchor; `review-log` prints `Waived (by the user)`
- [x] Run `node --test tests/reviews.test.ts` → PASS; copy the file to the other edition, run its suite → PASS; `cmp` the two copies → identical
- [x] Commit `feat(review-gate): add the user waiver verdict` in each repo

### Task 2: `Yes` carried across a conflict-free rebase

**Files:** Modify `reviews.ts` (both) · Test `tests/reviews.test.ts` (both)
**Interfaces:** `ReviewGateOptions.verifiedAt?: (where: string, sha: string) => boolean` (true when the session's checks passed on content equal to `sha` with a clean tree) · Produces `changeIdentity(where: string, sha: string, anchor: string): string | undefined` and `ReviewRecord.carriedFrom?: string`

- [x] Write failing tests: `rebased branch keeps its Yes` (Yes on A; `origin/main` moves by an unrelated file; branch rebased to B; `verifiedAt` → true; push of B → allowed, and a record for B with `carriedFrom: A`); `carry needs verified content` (same, `verifiedAt` → false → block listing "run the checks"); `context change needs a new review` (the base edits the line right above the branch's hunk → block); `amend with other content needs a new review`; `rename after Yes needs a new review`. Stub `changeIdentity` returning `undefined`
- [x] Run `node --test tests/reviews.test.ts` → expect FAIL on the carry assertions
- [x] Implement: `changeIdentity` = `git diff --no-color --no-ext-diff --binary --full-index --no-renames -U1 <merge-base>..<sha>` with `@@ … @@` line numbers stripped, hashed (sha256); in `uncovered`, when no record covers `sha`, take the newest five `Yes` records not on the anchor, and carry the first whose identity equals `sha`'s, only if `options.verifiedAt?.(where, sha)` is true; record `Yes` for `sha` with `base` = merge-base and `carriedFrom`; count the git calls against the existing chain budget
- [x] Run both suites → PASS; `cmp` the copies
- [x] Commit `feat(review-gate): carry a Yes across a conflict-free rebase`

### Task 3: reviewer dispatch decision

**Files:** Modify `reviews.ts` (both) · Test `tests/reviews.test.ts` (both)
**Interfaces:** Produces `branchRounds(where: string, projectDir: string, root?: string): number` and `checkReviewDispatch(input: { unverified: boolean; owed: string[]; verifyLine: string; rounds: number }): GuardDecision | undefined`

- [x] Write failing tests: `branchRounds` counts distinct `promptId`s of non-Yes records on commits in `<anchor>..HEAD` newer than the newest `Yes`/`Waived` there (two prompts → 2; two parallel reviewers in one prompt → 1; a Yes after them → 0); `checkReviewDispatch` → `block` naming every owed command and the verify line when `unverified`; `confirm` with "two review rounds without Yes" when `rounds >= 2`; `undefined` otherwise; block wins over confirm
- [x] Run → FAIL on the assertions
- [x] Implement both functions (pure decision; `branchRounds` reads records and `git rev-list`)
- [x] Run both suites → PASS; `cmp` the copies
- [x] Commit `feat(review-gate): decide reviewer dispatch`

### Task 4: Claude wiring

**Files:** Modify `hooks/hooks.json` (PreToolUse matcher adds `Agent`) · `lib/hooks.ts` (`HookInput.prompt`, `preToolUse` Agent branch, `userPromptSubmit` waiver, `verifiedAt` in the review gate options) · Create `skills/waive-review/SKILL.md` (`disable-model-invocation: true`) · Test `tests/hooks.test.ts`
**Interfaces:** Consumes Tasks 1–3

- [x] Live probe before the tests: a throwaway plugin dir in the scratchpad with a UserPromptSubmit hook that dumps stdin, `claude -p --plugin-dir <it> "/<plugin>:waive-review"` and a typed sentence containing it; record the exact `prompt` value in Progress. Match rule from the result: the trimmed prompt equals `/eng-kit:waive-review` or `/waive-review` (project install)
- [x] Write failing hook e2e tests: `Agent reviewer on unverified edits is denied` (state `unverified`, `subagent_type: "eng-kit:reviewer"` → `permissionDecision: "deny"` naming the verify script); same for `"reviewer"` and for `run_in_background: true`; `other agents pass`; `third round asks` (two recorded non-Yes prompts on the branch → `"ask"`); `waive-review prompt records Waived` (UserPromptSubmit with the probed prompt → record for HEAD, `additionalContext` names the SHA); `a mention doesn't waive` (prompt `please run /eng-kit:waive-review`) → no record; `push after rebase carries` (verified state, clean tree → allow)
- [x] Run `node --test tests/hooks.test.ts` → FAIL on those
- [x] Implement the wiring; the Agent branch loads state, runs `trackTree` + `creditByContent` within `KEY_BUDGET_MS` as `reviewerStop` does, and computes owed commands as `stopGates` does; `verifiedAt` = not `unverified` and `cleanAt(fresh, sha)`
- [x] Run `npm test`, `npm run typecheck`, `npm run validate` → PASS
- [x] Commit `feat(hooks): check reviewer dispatch and record the user waiver`

### Task 5: pi wiring

**Files:** Modify `extensions/guard.ts` · Test `tests/extensions.test.ts`
**Interfaces:** Consumes Tasks 1–3

- [x] Write failing tests: `subagent reviewer on unverified edits is blocked` (`tool_call` `subagent` with `agent: "reviewer"`, and with `tasks: [{ agent: "reviewer" }]`, while `verifyState.unverified`) → `{ block: true }` naming the owed commands; `third round confirms` (UI confirm called; declined → block; no UI → block); `/waive-review records Waived` (registered command handler → record for HEAD, notifies the SHA); `landing after rebase carries` with verified state
- [x] Run `node --test tests/extensions.test.ts` → FAIL
- [x] Implement: collect agent names from `input.agent`, `input.tasks[].agent`, `input.chain[].agent`; `pi.registerCommand("waive-review", …)`; `verifiedAt` from `verifyState` (not `unverified`, clean tree, HEAD = sha)
- [x] Run `npm test`, `npm run typecheck` → PASS
- [x] Commit `feat(guard): check reviewer dispatch and add /waive-review`

### Task 6: skills

**Files:** Modify `skills/executing-plans/SKILL.md`, `skills/requesting-code-review/SKILL.md`, `skills/requesting-code-review/references/review-gate.md`, `skills/receiving-code-review/SKILL.md`, `agents/implementer.md` if it mentions per-task review (both editions) · Test `tests/lint-skills.test.ts` (both)

- [x] Write failing lint rows: executing-plans contains no per-task reviewer dispatch (`Dispatch a fresh \`reviewer\`` absent) and no "After 3 rounds"; requesting-code-review names `waive-review` and "two rounds"
- [x] Run `node --test tests/lint-skills.test.ts` → FAIL on those rows
- [x] Edit: executing-plans per-task loop ends at the implementer's verified commit; Finish keeps one branch review. requesting-code-review: review only on verified code (the hook refuses otherwise), at most two rounds, then stop and offer ship (`waive-review`), fix without a round (then `waive-review`) or another round. receiving-code-review: the round-3 rule becomes the two-round rule. review-gate.md: `Waived`, carry, dispatch refusal. Keep word budgets
- [x] Run lint and full suites in both repos → PASS
- [x] Commit `docs(skills): one review per branch, two rounds, user waiver`
- [ ] Create eval `evals/review-once-per-branch` (Claude edition; copy the layout of `evals/review-round-cap`): a two-task plan in `docs/tasks/`, prompt "execute the plan with a subagent per task"; grader passes when no reviewer is dispatched before the last task's commit and one is dispatched after it
- [ ] Run `npm run eval -- --case review-once-per-branch` in the `kit-eval` Linux container (3 runs per arm) → with kit 3/3; record the result in `docs/EVALS.md`
- [ ] Commit `test(evals): add review-once-per-branch`

### Task 7: docs and release prep

**Files:** the docs listed in Post-implementation (both editions) · `package.json`, `.claude-plugin/plugin.json`, pi install pins · `CHANGELOG.md` · Test `tests/release.test.ts` (both)

- [x] Bump to 0.44.0 and run `node --test tests/release.test.ts` → expect FAIL until CHANGELOG and pins match
- [x] Update CHANGELOG 0.44.0 and every doc in Post-implementation; write the FRAMEWORK-SOURCES section (workspace, separate call, absolute path)
- [x] Run `npm test`, `npm run typecheck` (and `npm run validate` in Claude) → PASS
- [x] Commit `docs: describe the lighter local review` and `chore(release): 0.44.0`

## Progress

- Baseline (2026-12-01): kit verify script, all 6 checks pass (typecheck and test in src, src_claude, src_jig).
- Drift: none; the plan was written at this HEAD. Pre-flight: the Interfaces of Tasks 1–5 agree.
- Ruling: review-log shows the waiver through its stored report ("Waived by the user with the waive-review command…") under the existing `## Reviewer run <run> — <verdict>` line, instead of a special case in the script — one source of the text — cost if wrong: a one-line script change.
- Note: the `parseReview` assertion of the Task 1 round-count test passed before the change (a regression guard); its RED driver is `roundNumber`.
- Task 1: complete (pi ac58efc..d06c42f; verify --only typecheck and test of both editions → PASS, reviews.test.ts 122/122)
- Ruling: change identity drops `index` lines (text blob ids) and adds each binary file's new blob id, instead of `--binary --full-index` — with blob ids a base that changed another part of a file the branch changes would block every carry — cost if wrong: a binary change whose blob id matches but mode differs (mode lines stay in the diff, so none known).
- Ruling: the carried record names the reviewed commit in its stored report ("Yes carried from <sha>…"), not a new `carriedFrom` field — review-log already prints reports — cost if wrong: a field added later.
- Ruling: carry candidates are capped at five (`MAX_CARRY`) rather than counted against the chain budget — at most ~12 git calls — cost if wrong: a slow guard call on a huge repository.
- Note: hunk headings (the enclosing function line) stay in the identity; mutation with `-U0` alone did not break the context test, `-U0` plus dropped headings did. The no-carry and binary tests passed before the change (guards); their mutations (binary ids dropped; context and headings dropped) fail them.
- Task 2: complete (pi 1c3ea7d..23fe68b; verify --only typecheck and test of both editions → PASS)
- Ruling: `branchRounds` counts distinct (commit, prompt) pairs from HEAD back to the first commit with a passing record, not distinct prompts — an agent that runs round 1, fixes and round 2 in one user prompt would count one round — cost if wrong: none known; a rebase resets the count (old commits leave the walk), accepted since the threat model is a forgotten review, not an adversarial agent.
- Refactor: `readRecords` (every raw record) is now shared by `readReviews` and `branchRounds`.
- Task 3: complete (pi 99a0266..88e48e3; verify --only typecheck and test of both editions → PASS)
- Task 4: complete in the Claude edition (eng-kit 32963dd..8075c7d; see its task file for the UserPromptSubmit probe).
- Ruling: `checkReviewDispatch` takes `verifyLine` as a whole phrase (Claude: "`node …/verify.ts` as a command of its own"; pi: "the run_verification tool (or: …)") — pi runs checks with a tool, not a shell line — cost if wrong: none; one wording in the shared lib.
- Ruling: pi owes every configured command when unverified (its guard can't see the verify extension's per-command green set) — cost if wrong: a review blocked a little longer than Claude's for a docs-only edit with `paths`.
- Note: pi `verifiedAt` = no unverified edits (after `creditByContent`), HEAD = sha, `git status --porcelain` empty.
- Task 5: complete (pi 61c7e74..99bc302; verify --only typecheck and test of both editions → PASS)
- Ruling: the review-process text checks live in `tests/lint-skills.test.ts` (one test, both editions; the kit had no skill-text tests), and pi's linter knows `waive-review` as a name (an extension command there, not a skill).
- Ruling: the three skills were at their 800-word budget; the additions were paid for by condensing the Review gate paragraph of requesting-code-review, whose detail moved into `references/review-gate.md`.
- Ruling: eval `review-once-per-branch` not added. A run of the case on the main-branch kit (1 run, with-kit arm, `--keep-temp`, ~$1.43 for both diagnostic runs) showed the container sandbox makes Bash read-only (`git commit`, `sed -i`, `touch` fail), so the agent stops before Task 1 and neither kit reaches the reviewer decision; on macOS the sandbox can't run git. Criterion 1 rests on the text test; the case waits for a writable Bash sandbox (Follow-up). The two eval steps stay unticked.
- Task 6: complete except the eval steps (pi 99bc302..9c3a6ce; lint-skills both editions → pass; verify --only typecheck and test of both editions → PASS)
- Note: the release check (`node .github/release.ts check`) failed with "CHANGELOG.md has no \"## 0.44.0\" section" after the version bump and passes after the entry. Skill counts (36; 7 entry points) and the entry-point lists were updated with the docs. FRAMEWORK-SOURCES §11.58 written in the workspace.
- Task 7: complete (pi 5587c36..1cfc6bb; release check → ok 0.44.0; verify --only typecheck and test of both editions → PASS; validate → passed)
