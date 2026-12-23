---
name: machine-balance
description: Start child threads on the least-loaded connected machine with `bb balance pick`; inspect or change machine preferences with `bb balance`.
---

# Machine Balance

`bb balance` ranks the connected persistent machines by preference weight ×
cores × idle CPU × free memory, the same rule as T3 Code's load balancing.

## Spawning a child thread

Put the new thread on the least-busy machine that has this project:

```sh
machine=$(bb balance pick --project "$BB_PROJECT_ID") || machine=""
bb thread spawn --parent-self --project "$BB_PROJECT_ID" \
  ${machine:+--machine="$machine"} --prompt-file - ...
```

`bb balance pick` prints one host id. It exits non-zero with the reason when
no machine qualifies; the snippet then spawns without `--machine`, which runs
the thread on the local machine.

## Commands

- `bb balance status [--project <id>] [--json]`: one row per machine with
  preference, cores, CPU used, free memory, and score or skip reason. `*`
  marks the chosen machine.
- `bb balance pick [--project <id>] [--json]`: the chosen host id only.
- `bb balance prefer <machine-id-or-name> <prefer|normal|less-often|manual-only>`:
  how often a machine receives new threads. `manual-only` excludes it.

Without `--project`, every machine counts. With it, machines without a source
for that project are skipped.

A machine is skipped when it is offline, has no source for the project, is
`manual-only`, fails its resource check within 3s, has CPU at 95% or more, or
has 5% or less memory free. It is also skipped when free memory or disk is
below the plugin's configured minimum, or under critical memory pressure.

The plugin notifies the user when a machine stays overloaded. Do not lower the
limits (`bb plugin config machine-balance`) to make a machine qualify unless
the user asks.
