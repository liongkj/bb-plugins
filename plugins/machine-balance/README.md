# Machine Balance

A [BB](https://getbb.app) plugin that starts each new thread on the connected machine with the most free CPU and memory, weighted by a preference you set per machine. It uses the load-balancing rule from [T3 Code](https://github.com/pingdotgg/t3code).

## What you get

- **New threads pick their machine.** The composer opens on BB's usual machine, then moves to the best one for the project. A machine you pick by hand stays picked until you send the thread, and a draft that points at a folder on one machine stays on that machine.
- **A Machines settings section.** It shows each machine's live load, its score, the machine chosen right now, and a preference: Prefer, Normal, Less often, or Manual only.
- **A `bb balance` command.** Agents use it to spawn child threads on the least-busy machine.

When no machine qualifies, the composer stays on BB's usual machine and a notice names the reasons.

## Install

Requires **BB 0.50 or newer** and at least two connected machines to have an effect.

Install **Machine Balance** from the plugin marketplace in BB's settings, or from the command line:

```sh
bb plugin install git:https://github.com/Jonathanm10/bb-plugin-machine-balance.git@^0.1.0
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

Preferences are stored in the plugin's storage on the BB server. Nothing leaves your machines.

## Command line

```sh
bb balance status [--project <id>] [--json]
bb balance pick [--project <id>] [--json]
bb balance prefer <machine-id-or-name> <prefer|normal|less-often|manual-only>
```

`status` prints one row per machine with its preference, cores, CPU used, free memory, and score or skip reason. `pick` prints the chosen machine ID, and exits non-zero with the reason when no machine qualifies.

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
- `lib/auto-pick.ts`: the pure rules for that move.

## More BB plugins by Jonathan M.

- [Shelves](https://github.com/Jonathanm10/bb-plugin-shelves): a sidebar with Working, Active and Settled shelves, snooze, and automatic settling.
- [Hunch](https://github.com/Jonathanm10/bb-plugin-hunch): predicts your next prompt from a fork of the thread's own session.
- [Project Picker](https://github.com/Jonathanm10/bb-plugin-project-picker): Cmd+N opens a searchable project list and starts a new thread in the one you pick.
- [Thread On Branch](https://github.com/Jonathanm10/bb-plugin-thread-on-branch): adds "New thread on `<branch>`" to every thread menu.

## Credits

The ranking rule and the host sampler are ported from [T3 Code](https://github.com/pingdotgg/t3code) by T3 Tools Inc. (`packages/client-runtime/src/load-balancing.ts` and `apps/server/src/resourceTelemetry/HostResources.ts`).

## License

MIT. [LICENSE](LICENSE) keeps T3 Tools Inc.'s copyright notice beside mine.
