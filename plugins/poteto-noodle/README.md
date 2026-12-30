# Poteto Noodle for bb

Turns a backlog into reviewed pull requests, one bb thread per stage. The model
is [poteto/noodle](https://github.com/poteto/noodle) (skills with a `schedule:`
line, a scheduler agent, orders made of stages). The code is new: bb already has
the threads, worktrees and machine limits.

See [PLUGIN_OVERVIEW.md](PLUGIN_OVERVIEW.md) for behaviour and limits.

## Use

```sh
bb plugin install git:https://github.com/liongkj/bb-plugins.git@main --plugin poteto-noodle
bb plugin config poteto-noodle set repos '[{"projectId":"proj_...","hostId":"host_..."}]'
bb poteto-noodle run-once --repo my-app --task "Fix the empty state on the plants page"
bb poteto-noodle status
```

| Command | Does |
| --- | --- |
| `run-once [--repo] [--task]` | Starts one scheduler thread |
| `status [--json]` | Last run, orders, stages, threads |
| `approve <order>` | Starts a waiting order (`mode` is `manual`) |
| `retry <order>` | Continues a stopped order |
| `stop <order>` | Ends an order and its thread |
| `pause`, `resume` | Stops and starts dispatch of new stages |

## How an order moves

```
waiting --approve--> active --last review passes--> done
                       |
                       +-- fail: back to the last work stage, new agent
                       +-- second fail: one diagnosis, then stopped
                       +-- thread archived or not startable: stopped
```

- Stage threads are subthreads of their scheduler. The scheduler is a subthread of
  the thread that ran `run-once`, if there is one. bb notifies each
  parent by itself. If the scheduler is archived, later stages start at the top
  level.
- A `ref` in one of the `trackers` is a bb Tasks item, and noodle keeps its status:
  active is `in_progress`, done is `in_review`, stopped is `backlog`. It never
  reopens a task that a person closed. Tasks does not publish these methods, so a
  failed write is logged and tried again by the sweep.
- A stage ends only through `poteto_noodle_finish_stage`. A thread that goes idle without
  it gets two reminders, then counts as a failure.
- A thread that fails (usage limit, crash) is `stalled`, not failed work. It frees
  its slot and continues when the thread runs again.
- bb does not replay events after a restart. A sweep every five minutes compares
  open stages with their threads.
- Tool calls are authorized by the calling thread's row in the plugin's database.

Not built yet: automatic runs, a page in the app, merging.

## Develop

```sh
npm install
npm run check
npm run build
```
