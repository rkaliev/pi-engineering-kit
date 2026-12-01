---
description: Verify, review and integrate the current branch
---
If the branch still carries a task file (`docs/tasks/`), finish it as in the executing-plans skill (Finish, steps 1–2): the plan's Post-implementation docs, then move what lasts into docs/, show me its Follow-ups, and delete it in one commit. Rebase onto the base now if needed.

Then use the verification-before-completion skill on the current branch. If any check fails, stop and report it.

Then, unless the current HEAD already has a reviewer `Yes`, use the requesting-code-review skill on this exact HEAD and re-review after fixes, at most two rounds: then stop and let me decide, as that skill says. A verdict covers only the commit it reviewed: any change after it (a commit, an amend, a rebase with conflicts, a docs edit) needs a new review, and the review gate asks me before a PR or a merge into the base otherwise; a conflict-free rebase keeps the `Yes` once the checks pass on it.

Then follow the finishing section of the git-workflow skill: with a reviewer `Yes` on HEAD (or my `/waive-review`, which asks me at the landing), push the work branch and open the PR yourself, unless I asked to merge locally, keep or discard. Merging, keeping and discarding are my choice: wait for it, and never merge without me. After a push, offer to follow CI as described in git-workflow ("After a push").

Under `checks: ci` or `review: server` in guard.json the order changes: once the checks pass on HEAD (under `checks: ci`, only the fast ones), push the work branch and open the PR without a local review, then follow it with the watcher, which is required there. Under `review: server` the server reviews; under `checks: ci` alone, review the head when the watcher reports `review-due`. The PR is ready on the watcher's `ready`, not before.

In your final summary, tell me to run `/usage` for the branch's token use (the main session and each subagent type).
