---
name: poteto-noodle
description: Run and steer noodle, the loop that turns a backlog into reviewed pull requests with one bb thread per stage. Use when the user asks to run noodle, start or check a noodle order, find out why an order stopped, or make a repository skill schedulable.
---

# Noodle

Noodle turns planned work into **orders**. An order targets one repository and
has **stages** (starting with a work stage such as `execute`, ending with
`review`). Each stage runs in its own bb thread and git worktree. Noodle stops
at a pull request ready for a person; it never merges or deploys.

## Three ways to schedule & run

### 1. Directly from chat (no separate scheduler thread)

When you and the user have already planned the task in chat, submit the order
directly with `bb poteto-noodle submit`:

```sh
bb poteto-noodle submit --order '{
  "projectId": "monitoringconfiggui",
  "ref": "CS-2",
  "title": "Short title",
  "rationale": "Why this and why now",
  "stages": [
    {"do": "execute", "prompt": "What must be true, files/symbols, how to prove it, out of scope"},
    {"do": "review", "prompt": "What behaviour and checks to verify"}
  ]
}'
```

- Stage threads become subthreads of your chat thread, so bb notifies you when they finish.
- If `ref` is omitted, Noodle automatically creates a linked bb Task in that repo's tracker project.

### 2. From bb Tasks (Tasks -> Noodle)

Open any task in **Tasks** and use the **Noodle** card:
- Click **Add <project>** / **Add & Run** (if the project isn't allowed yet) or **Run with Noodle**.
- Watch the live stage pipeline, click thread/PR links, and **Approve / Retry / Stop** directly on the task card.
- Manage allowed projects and machines visually in Noodle Settings (**Allowed projects**).

### 3. From CLI / backlog (`run-once`)

```sh
bb poteto-noodle run-once --repo monitoring-app --task "Exactly what to do"
bb poteto-noodle run-once                 # scheduler picks from configured `trackers` in todo
bb poteto-noodle status                   # orders, stages and thread ids
```

The spawned scheduler thread uses `schedulerProvider` / `schedulerModel` / `schedulerEffort`
when set (falling back to `provider` / `model` / `judgeEffort`), while `execute`, `review`,
and `diagnose` stages use `provider` / `model`.

bb notifies parent threads by itself, so do not poll.

If a repository is refused, ask the user before adding it (either via GUI in Tasks / Noodle Settings or via `bb plugin config poteto-noodle set repos`).

## The backlog

| Status | Means | Moved by |
| --- | --- | --- |
| `backlog` | Not ready, or stopped and needs a person | person, noodle |
| `todo` | Ready for an agent | person |
| `in_progress` | An order is running | noodle |
| `in_review` | Its pull request waits for a person | noodle |
| `done` | Merged | person |

## When an order stops

Read the note in `bb poteto-noodle status` (or the Noodle card in Tasks) first.

- **Diagnosis**: two stages failed, then one agent tested what they both assumed.
  Fix or decide what it names, then `bb poteto-noodle retry <order>` (or click **Retry**).
- **Could not start a thread**: fix the machine or project, then retry.
- **Thread archived or deleted**: someone ended it. Ask before you retry.
- **Stalled** (e.g. usage limit): continues automatically when that thread runs again.

`bb poteto-noodle stop <order>` ends one order. `bb poteto-noodle pause` / `bb poteto-noodle resume` pauses or resumes starting new stages.

## Make a repository skill schedulable

Add one `schedule:` line to the frontmatter of `.agents/skills/<name>/SKILL.md`:

```yaml
schedule: After a change to a chart component, before review
```

`execute` and `review` are built in and cannot be replaced.
