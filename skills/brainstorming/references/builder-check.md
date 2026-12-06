# Builder check

Part of brainstorming, Architectural path, step 5. The task file's description is written; before the user reviews it, a reader who wasn't in the conversation checks that someone could plan from it.

## Dispatch

A fresh `scout` from pi-subagents (read-only). Never `reviewer`: the kit's review gate counts its runs as code reviews. Fill the domain and the path:

```
You are a capable <domain, e.g. "backend engineer", "Android developer">. You have been handed the task file
<path> and asked to write an implementation plan from it. You cannot talk to the person who wrote it.

Read the file and the code it names. Report only the questions you would need answered before you could plan
this well: places where you would have to guess and a wrong guess would matter. For each, give the question
and why the answer changes the plan. Rank them, most important first.

Also report a criterion with no way to verify it, and more work than one plan holds (over about 300 lines
or ten criteria). Skip what the file explicitly leaves to the implementer, what you could reasonably decide
yourself, and wording nitpicks. If nothing important is left, say "nothing important left". Do not edit or
create any file; reply with the questions only.
```

Without subagents, do the same read yourself in a separate pass: re-open the file cold and answer that prompt.

## Sort the questions

- **Answered already** by the conversation or the repo: write the answer into the file.
- **Minor:** a sensible implementer could settle it without changing what gets built. Decide it and record it in Decisions, marked **assumed**.
- **The user's:** only they can answer it, and the answer changes what gets built.

Bring the user's questions in one message, most important first, each with your recommendation. Update the file with their answers, then ask them to review it, listing the calls you marked **assumed** so they can check those while reading. That is the only round of questions the check produces.
