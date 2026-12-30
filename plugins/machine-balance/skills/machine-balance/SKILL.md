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

1. Find the repository's own project, then ask where to build. The current thread
   may belong to a parent folder's project, so look the project up from the
   repository:

   ```sh
   repo=$(dirname "$(git rev-parse --path-format=absolute --git-common-dir)")
   project=$(bb project list --json | jq -r --arg p "$repo" \
     'first(.[] | select(any(.sources[]; .path == $p)) | .id) // empty')
   here=$(bb status --json | jq -r .thread.environment.hostId)
   echo "project=$project here=$here"
   bb balance plan --project "$project" --prepare --json
   ```

   `hostId` is the machine. `box` is its build box: a worktree kept between
   builds, so installed packages and build caches are still there. `builds` lists
   the last builds on that machine, newest first, with the command, time, exit
   code and cache folders. Reuse a command that worked instead of working it out
   again.

2. Run the work here when `hostId` equals `here`. When `project` is empty or no
   machine qualifies, do not go around the limits with `ssh` or `--machine`: tell
   the user the reason, and run it here only if this machine has room
   (`bb balance status`).

3. The other machine sees only pushed commits. If the branch has unpushed work
   and you may not push it, ask the user first. Files outside git, such as
   `.env`, are not there either.

4. Choose the environment for the child thread:

   - `box` is free: `--environment <box.environmentId>`.
   - `box` is `null`: create it once, wait until it is ready, then use its id.

     ```sh
     box=$(bb environment create --project "$project" --machine "$machine" \
       --name build-box --json | jq -r .id)
     until bb environment show "$box" --json | jq -e \
       '(.environment // .).status | . == "ready" or . == "error"' >/dev/null; do sleep 3; done
     ```

     The name must be `build-box`. bb keeps this worktree until the plugin's
     cleanup or `bb environment delete <id>` removes it, so tell the user you
     created it.
   - `box.busy` is true: do not share it. Use
     `--machine "$machine" --new-environment worktree --base-branch <branch>`.

5. Start the child thread, with the exact commands in the prompt:

   ```sh
   bb thread spawn --parent-self --project "$project" --environment "$box" \
     --title "Offload: <what>" --prompt-file - <<'PROMPT'
   This is offloaded work. Run it on this machine and do not offload it again.
   Run this as one command, with a timeout long enough for the build:

   git fetch -q origin && git checkout -q --force --detach origin/<branch> || exit 1
   start=$(date +%s)
   <install and build commands>
   code=$?
   bb balance record --command "<the build command>" --exit "$code" \
     --seconds $(( $(date +%s) - start )) --commit "$(git rev-parse --short HEAD)" \
     --cache <folder> --cache <folder>

   Report the exit code and the relevant output of any failure.
   Do not change code, commit, push, or run `git clean`.
   PROMPT
   ```

   Pass `--cache` for each folder that makes the next build faster, such as
   `node_modules` or the build tool's cache folder. Check that it exists.

   Tell the user which machine it runs on. bb wakes this thread when the child
   finishes, so do not poll it. A child may wait for its turn when its machine is
   at its thread limit.

6. When you have the result and need nothing more from the child thread, archive
   it: `bb thread archive <id>`. The box and its caches stay. An open thread keeps
   an unused box from ever being cleaned up.

If a build in the box fails in a way that the code does not explain, repeat it in
a new worktree before reporting it: a stale cache can be the cause. For a release
build, always use a new worktree.

Use `ssh` to another bb machine only for quick checks. bb cannot count work
started that way, limit its memory, or clean it up.

## Spawning any child thread

Put the new thread on the least-busy eligible machine. If the user enabled automatic checkout preparation, `--prepare` may use BB’s managed clone to create a source on the best missing machine:

```sh
machine=$(bb balance pick --project "$BB_PROJECT_ID" --prepare) || machine=""
bb thread spawn --parent-self --project "$BB_PROJECT_ID" \
  ${machine:+--machine="$machine"} --prompt-file - ...
```

`bb balance pick` prints one host id. Without `--prepare` it is a read-only lookup. With `--prepare` it may prepare one missing checkout only if the user enabled auto-sync. It exits non-zero with the reason when
no machine qualifies; the snippet then spawns without `--machine`, which runs
the thread on the local machine.

## Commands

- `bb balance status [--project <id>] [--json]`: one row per machine with
  preference, cores, CPU used, free memory, and score or skip reason. `*`
  marks the chosen machine.
- `bb balance plan --project <id> [--prepare] [--json]`: where to run the next build, its
  build box, and the last builds there.
- `bb balance record ...`: remember a build, from the thread that ran it.
- `bb balance boxes [--rescan] [--json]`: each build box's size, largest
  artifacts and last use, and the disk left on its machine.
- `bb balance clean [--unused-days <n>] [--yes]`: remove unused build boxes.
  Without `--yes` it only shows which. Use `--yes` only when the user asks.
- `bb balance pick [--project <id>] [--prepare] [--json]`: the chosen host id only.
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
