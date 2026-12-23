---
name: machine-balance
description: Offload heavy builds, full test suites and large installs to the bb machine with the most room, in a child thread instead of over ssh. Use before heavy work, when this machine is overloaded, or when the user asks to use another machine. Also shows machine load and changes machine preferences with `bb balance`.
---

# Machine Balance

`bb balance` ranks the connected persistent machines by preference weight ×
cores × idle CPU × free memory, the same rule as T3 Code's load balancing.

## Offload heavy work

Heavy means a full build, a full test suite, compiling a toolchain, or a large
install. Run quick or single-file checks here.

1. Find the repository's own project and the machine with the most room. The
   current thread may belong to a parent folder's project, so look the project up
   from the repository:

   ```sh
   repo=$(dirname "$(git rev-parse --path-format=absolute --git-common-dir)")
   project=$(bb project list --json | jq -r --arg p "$repo" \
     'first(.[] | select(any(.sources[]; .path == $p)) | .id) // empty')
   here=$(bb status --json | jq -r .thread.environment.hostId)
   machine=$(bb balance pick --project "$project")
   echo "project=$project here=$here machine=$machine"
   ```

2. Run the work here when `machine` equals `here`. When `project` is empty or no
   machine qualifies, do not go around the limits with `ssh` or `--machine`: tell
   the user the reason, and run it here only if this machine has room
   (`bb balance status`).

3. The other machine sees only pushed commits. If the branch has unpushed work
   and you may not push it, ask the user first. Files outside git, such as
   `.env`, are not there either.

4. Start the child thread, with the exact commands in the prompt:

   ```sh
   bb thread spawn --parent-self --project "$project" --machine "$machine" \
     --new-environment worktree --base-branch "$(git branch --show-current)" \
     --title "Offload: <what>" --prompt-file - <<'PROMPT'
   This is offloaded work. Run it on this machine and do not offload it again.
   Run: <commands>
   Report each command's exit code and the relevant output of any failure.
   Do not change code, commit or push.
   PROMPT
   ```

   Tell the user which machine it runs on. bb wakes this thread when the child
   finishes, so do not poll it. A child may wait for its turn when its machine is
   at its thread limit.

Use `ssh` to another bb machine only for quick checks. bb cannot count work
started that way, limit its memory, or clean it up.

## Spawning any child thread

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
