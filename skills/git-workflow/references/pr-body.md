# The PR body

git-workflow's option 2 (push and open a PR) writes the body in this order:

- one or two sentences on what changed and why;
- at most seven bullets for the decisions a reviewer needs;
- `Out of scope:` bullets for what was deliberately left out;
- how it was verified: the commands run, and how each new test was seen failing first, as test-standard defines it;
- risks and rollback;
- screenshots for UI;
- a link to the task file at the last commit that had it (`blob/<sha>/docs/tasks/…`), and the issue it closes (`Closes …`) last.
