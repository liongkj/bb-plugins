---
name: poteto-noodle-schedule
description: Choose the next work for noodle and submit it as orders. Only for the noodle scheduler thread.
---

# Choose the next work

You decide what is worth doing now. You do not do it.

1. **Find candidates.** If the prompt names a task, that is the only candidate.
   Otherwise read the backlog: `bb tasks list --project <PREFIX> --status todo --sort priority --json`,
   then `bb tasks show <KEY>` for each one you consider. Only `todo` is ready: a
   person put it there. Never pick from another status. If the task links to a
   GitHub issue, that issue is the specification: read it with `gh issue view`.
2. **Drop what cannot finish alone.** Skip an item when it needs a decision, a
   secret, production access, a deploy or a repository that is not allowed. Skip
   it when a recent order or an open pull request already covers it.
3. **Check the premise.** Read enough code to know that the problem is still
   there and where. If it is already fixed, do not order it.
   Do not leave a dropped task in `todo`, or every run checks it again. Comment
   with the reason and evidence (`bb tasks comment <KEY>`), then set its status:
   `in_review` if it looks fixed, `backlog` if a person must decide or something
   else must land first. A task that only waits for a free slot stays in `todo`.
4. **Write the orders.** Prefer one small order that can be reviewed in one
   sitting. Do not submit more orders than there are free slots. Two orders must
   not change the same files. Work across repositories is one order for each, and
   the second waits until the first is merged.
5. **Submit** with `poteto_noodle_submit_orders`. If it refuses, correct the list and
   call it again. Set `ref` to the task key. Noodle then moves the task itself.

An empty list is a good answer. Do not invent work to fill a slot.

## Stages

Start with `execute` or another work stage. End with `review`. Add a stage between
them only when its description fits this change.

Each stage's agent sees only its own prompt and the earlier reports. Put these in
the prompt:

- the wrong or missing behaviour, and what must be true when it is done
- the files or symbols you found
- how to prove it: the command, or the screen and what it must show
- what is out of scope

Say what must be true, not how to write the code. For `review`, name the behaviour
that must be checked, not your opinion of the solution.
