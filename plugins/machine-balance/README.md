# Machine Balance

A [BB](https://getbb.app) plugin that starts each new thread on the connected machine with the most free CPU and memory, weighted by a preference you set per machine. It uses the load-balancing rule from [T3 Code](https://github.com/pingdotgg/t3code).

This is a fork of [Jonathan M.'s Machine Balance](https://github.com/Jonathanm10/bb-plugin-machine-balance) 0.1.0. It adds memory, disk and memory-pressure limits, and notifications when a machine stays overloaded. It keeps the plugin ID `machine-balance`, so it replaces the original rather than running beside it.

## What you get

- **New threads pick their machine.** The composer opens on BB's usual machine, then moves to the best one for the project. A machine you pick by hand stays picked until you send the thread, and a draft that points at a folder on one machine stays on that machine.
- **A Machines settings section.** It shows each machine's live load, its score, the machine chosen right now, and a preference: Prefer, Normal, Less often, or Manual only.
- **A `bb balance` command.** Agents use it to spawn child threads on the least-busy machine.

When no machine qualifies, the composer stays on BB's usual machine and a notice names the reasons.

## Install

Requires **BB 0.50 or newer** and at least two connected machines to have an effect.

```sh
bb plugin install git:https://github.com/liongkj/bb-plugins.git@main \
  --subdirectory plugins/machine-balance
```

The plugin ID is `machine-balance` and the CLI is `bb balance`. Preferences are under **Settings > Plugins > Machine Balance**, in the **Machines** section.

## How a machine is scored

```text
score = preference weight × cores × (1 − CPU used) × free memory fraction
```

| Preference | Weight |
| --- | --- |
| Prefer | 100 |
| Normal | 50 |
| Less often | 25 |
| Manual only | 0 |

Each machine samples its own CPU (two readings 200 ms apart) and available memory (`vm_stat` on macOS, `/proc/meminfo` on Linux), and caches the sample for five seconds. A machine is skipped when it is offline, has no source for the project, is set to Manual only, does not answer within three seconds, has a sample older than 15 seconds, has CPU at 95% or more, or has 5% or less memory free.

Preferences are stored in the plugin's storage on the BB server. The only thing the plugin sends out is a notification, which carries the machine's name and its load; turn `alerts` off to stop that.

## Limits and notifications

A machine is also skipped when it is short of memory or disk, or when its kernel reports critical memory pressure. Under warning pressure it still qualifies, at half its score. Swap in use is shown but never counts by itself: an idle machine can keep cold data swapped out for days.

Once a minute the plugin checks every connected machine, whatever its preference. When one stays overloaded it sends a notification through bb's **Push notifications** plugin, and another when the machine has recovered for as long.

| Setting | Default |
| --- | --- |
| `minFreeMemoryGb` | 4 |
| `serverMinFreeMemoryGb` (the machine that runs bb) | 8 |
| `minFreeDiskGb` (home volume) | 10 |
| `alerts` | `true` |
| `alertAfterMinutes` | 3 |
| `alertCooldownMinutes` | 60 |
| `agentOffload` | `true` |
| `buildBoxCleanup` (`off`, `daily`, `weekly`, `monthly`) | `off` |
| `buildBoxUnusedDays` | 14 |

Change them in **Settings > Plugins > Machine Balance** or with `bb plugin config machine-balance set <key> <value>`.

## Agents offload heavy work by themselves

While `agentOffload` is on (the default), every agent is told to run full builds, full test suites and large installs in a child thread on the machine with the most room, and not over `ssh`. The bundled `machine-balance` skill has the steps. Agents may start those child threads without asking. An agent picks this up when its session starts, so a session that is already running keeps its old instructions.

This is guidance to the agent, not a block. The project needs a copy on the other machine (`bb project source add`), and the branch must be pushed.

### Build boxes

The first offloaded build of a project on a machine creates a worktree named `build-box`, and later builds go back to it, so installed packages and build caches are still there. The plugin also remembers the last five builds of each project on each machine: command, time, exit code, commit and cache folders. A machine with a free build box counts as having twice the room when choosing where to build; an overloaded machine is still skipped.

- `bb balance plan --project <id>` shows where the next build would go, and the last builds there.
- A build box that is in use is not shared: the next build gets a new worktree.

Every hour the plugin measures each build box: its size, the folders git ignores in it (packages, caches, build output), the disk left on its machine, and when it was last used. Last use is the newest of its threads, its recorded builds, its last checkout, and changes at the top of those folders. The **Build boxes** settings section and `bb balance boxes` show the result. bb's own **Storage** page counts these worktrees but does not measure them.

Unused boxes are removed on the schedule you choose with `buildBoxCleanup`, at 03:00 in the bb server's time zone. It is off by default. A box is kept when it:

- was used within `buildBoxUnusedDays`;
- has a thread that is not archived, even an idle one;
- has uncommitted files, or commits on no branch, remote or tag;
- could not be checked, for example because its machine is offline.

The plugin only looks at worktrees named `build-box`, so do not give that name to a worktree you want for something else. To remove boxes by hand, run `bb balance clean` to see which are unused and add `--yes` to remove them, or `bb environment delete <id>` for one box.

## What it does not do

It checks load when a thread starts, so it does not stop or move threads that already run, and it does not cap a build's memory. A notification also cannot leave a bb server that has itself frozen.

## Command line

```sh
bb balance status [--project <id>] [--json]
bb balance pick [--project <id>] [--json]
bb balance prefer <machine-id-or-name> <prefer|normal|less-often|manual-only>
bb balance boxes [--rescan] [--json]
bb balance clean [--unused-days <n>] [--yes] [--json]
```

`status` prints one row per machine with its preference, cores, CPU used, free memory, memory pressure, swap used, free disk, and score or skip reason. `pick` prints the chosen machine ID, and exits non-zero with the reason when no machine qualifies.

To spawn a child thread on the least-busy machine:

```sh
machine=$(bb balance pick --project "$BB_PROJECT_ID") || machine=""
bb thread spawn --parent-self --project "$BB_PROJECT_ID" \
  ${machine:+--machine="$machine"} --prompt-file -
```

The bundled `machine-balance` skill gives agents the same instructions.

## Development

```sh
npm install
npm test                 # unit tests for the rank rule, the draft move and the vm_stat parser
npx tsc -p . --noEmit
bb plugin build
bb plugin install . --yes
bb plugin reload machine-balance
```

- `lib/balance.ts`: the pure `rank` rule.
- `host.ts` and `lib/host-resources.ts`: the `bb.host` entry each machine runs to sample its CPU and memory.
- `server.ts`: probes machines, ranks them, serves the app's RPCs and the `bb balance` CLI, and stores preferences.
- `app.tsx`: moves each new-thread draft to the chosen machine, and renders the settings section.
- `lib/alerts.ts`: the pure rules for when to notify.
- `lib/builds.ts`: remembered builds and the choice of build box.
- `lib/boxes.ts` and `lib/measure-box.ts`: what a build box uses, and when it may be removed.
- `lib/instructions.ts`: the text agents receive while `agentOffload` is on.
- `lib/auto-pick.ts`: the pure rules for that move.

## Credits

The plugin is by Jonathan M.; this fork adds the limits and notifications. The ranking rule and the host sampler are ported from [T3 Code](https://github.com/pingdotgg/t3code) by T3 Tools Inc. (`packages/client-runtime/src/load-balancing.ts` and `apps/server/src/resourceTelemetry/HostResources.ts`).

## License

MIT. [LICENSE](LICENSE) keeps T3 Tools Inc.'s copyright notice beside mine.
