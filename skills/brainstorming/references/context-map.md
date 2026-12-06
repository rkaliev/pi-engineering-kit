# Context map

Gather this before asking the user anything, so that questions are about decisions, not about facts the repo already answers. Keep every section; write `none` instead of dropping one. At most ten items per section, each with a path.

- **Request:** the user's words, the linked issue or task file, and the task whose Follow-ups it comes from.
- **Relevant files:** entry points, the modules the change touches, their tests.
- **Patterns to follow:** how similar features are built here (one example path each).
- **Key types and interfaces:** the contracts the change consumes or changes.
- **Test conventions:** framework, layout, levels in use, fixtures, how to run a single test.
- **In-flight work:** open branches, uncommitted changes, recent commits in these files.
- **Standards:** the agent manifest (CLAUDE.md or AGENTS.md) and the path rules that match these files, decision records, linters that apply.
- **Stack:** versions from their source files, not from memory.

Tickets, old task files and docs are hypotheses: check each claim you rely on against the code and its tests. Then write back: **Intent** (one sentence), **Assumptions** (at most five, each one the user can reject) and **Open questions** (only decisions the code cannot answer).

## Splitting a request

Give the later tasks their order and the contracts between them (API, data, events). Split only at seams: each task delivers value or a rollout step and is green on its own. Never cut a coherent change to fit a size; give it a longer plan and ordered commits. Each later task gets its own task file, branch and PR, usually in a fresh session. There is no roadmap file: when a task finishes, its Follow-ups go to the user. A description over about 300 lines or ten criteria usually hides several concerns: if they split at a seam, move the rest to Follow-ups.
