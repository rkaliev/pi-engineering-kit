---
name: brainstorming
description: Use before any creative or behavior-changing work - building a feature, component, screen, endpoint or project, adding functionality, or modifying how something behaves
---

# Brainstorming: from idea to approved design

The goal is an understanding the user can recognize and correct, and approval of it before any implementation.

<HARD-GATE>
Do not write product code, scaffold, install dependencies or invoke an implementation skill until the selected path's approval is given. Read-only exploration is allowed. An approval covers only the stage you actually presented.
</HARD-GATE>

## 1. Classify, out loud

Say which path you are taking so the user can override it: "This looks bounded, so I'll propose a short design here."

- **Spike**: a feasibility question. Present the question and the probe in 2–3 sentences, get a nod, investigate cheaply, and report a recommendation. Anything you built is throwaway.
- **Bounded**: a well-scoped change to a flow that already exists in this repo. If there is no existing flow to read, it is not bounded.
- **Architectural**: a new project or subsystem, or a change to interfaces other code depends on.

When in doubt, take the heavier path. Hidden complexity found mid-task moves you up a path, never down.

## 2. Understand

1. Build the context map first (`references/context-map.md`), then write back Intent, up to five Assumptions and the Open questions.
2. If the request contains several independent subsystems, say so before refining any one of them and propose separate tasks: the one to start now, and the others one line each in its Follow-ups. How to split: `references/context-map.md`.
3. **Ask only what changes the result:** a question whose answer changes what gets built and that neither the request nor the repo answers. Otherwise state your call and reason as a proposal the user can correct. Process calls are yours (file locations, documents, whether to read further): make them and say so. Purpose, users, constraints and success criteria are ground to cover, not a questionnaire. If the request doesn't say why, ask that first, openly, with no options or examples. Once the why is known, a choice you can name gets options, their trade-offs and your recommendation. Ask **one question per message**, saying what the answer changes. A stack the user hands you is your call: choose and say so (choosing-a-stack).
4. Write back your understanding (outcome, constraints, success criteria), separating what the user said from your assumptions. Invite correction.

Also settle what is expensive to change later: for money, currency, rounding and idempotency; for POS, offline mode and fiscal law; for mobile and desktop, OS versions and distribution. Load the matching platform or domain skill.

## 3. Design

- **Bounded:** present a short design: the approach, the files touched, how each criterion will be tested. Then **stop and wait for an explicit yes**. Presenting and starting in the same message skips the gate. If the context leaves nothing open, this design is your first reply.
- **Architectural:**
  1. Propose 2–3 approaches with trade-offs, recommended one first. Apply YAGNI to every option.
  2. Present the design in sections sized to their complexity: architecture, components and interfaces, data flow, error handling, testing, rollout or migration. Confirm each section.
  3. Keep units small, with one purpose and clear interfaces; follow existing patterns, with only the refactors this goal needs.
  4. On a work branch (git-workflow), write the task file `docs/tasks/YYYY-MM-DD-<topic>.md` from `../../templates/task.md`, keeping its exact headings: the user's request verbatim, then the description; Plan and Progress stay "None yet". A task file it replaces is deleted in the same commit; git keeps it.
  5. **Builder check** (`references/builder-check.md`): a fresh `scout` (pi-subagents), never `reviewer`, reads the file as its implementer. Write in what is answered, mark your minor calls **assumed**, and bring the user's questions in one message.
  6. Ask the user to review the file. Only the user approves: on their explicit yes, set `Status: design approved (YYYY-MM-DD)` and commit the task file. The next step is **writing-plans**. Invoke nothing else.

For a task someone else will do, `/new-task` writes the same file with only the description.

## Red flags

| Thought | Reality |
|---|---|
| "Too simple to need a design" | A bounded change needs two sentences and a yes. That's cheap. |
| "I'll call it bounded and skip the task file" | Reaching for a label to skip work is the doubt. Take the heavier path. |
| "I know this kind of app" | Bounded measures the repo, not your familiarity. |
| "The spike works, I'll keep it" | Keeping it is a new request. Classify it. |
| "They liked the design, so the plan is approved" | Design and plan each need their own approval. |
| "I'll offer a menu of reasons" | Ask why openly. Options steer. |
| "I'll ask where to put the doc" | Process calls are yours. Make it and say so. |
