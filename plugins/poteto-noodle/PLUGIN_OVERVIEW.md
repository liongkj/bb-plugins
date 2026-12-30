Noodle turns a backlog into reviewed pull requests. One agent chooses the work,
others do it, and a different one checks it.

## What you get

- `bb poteto-noodle run-once` starts a scheduler thread. It reads your bb Tasks
  backlog, or the one task you give it, and submits orders.
- Each order gets its own worktree in one allowed repository. Each stage is a
  normal bb thread that you can open and read, nested under its scheduler.
- Every order ends with a review by an agent that did not write the change.
- After a failure a new agent tries again with the earlier report. After two, one
  agent looks for the assumption they shared, then the order stops for you.
- Repository skills join in with one `schedule:` line.

## Limits

- It never merges and never deploys. An order ends at a pull request that is
  ready for a person. This is an instruction to the agents, not a lock: use branch
  protection if you need one.
- Orders can target only the repositories in the `repos` setting. It starts empty.
- Two stages run at the same time by default (`maxParallel`).
- Set `mode` to `manual` to approve each order first.

## Requirements

The Tasks plugin for a backlog, and `gh` signed in on the machines that run the
work.
