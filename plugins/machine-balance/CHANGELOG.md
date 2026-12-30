# Changelog

## [0.2.1]

### Added

- Optional automatic Git checkout preparation for the best eligible machine, disabled by default.
- Explicit `--prepare` for actual CLI placements; status and normal lookups remain read-only.
- Coalescing concurrent checkout requests, resource rechecks and fallback after clone failure.

## [0.2.0]

First release of the fork in liongkj/bb-plugins.

### Added

- Machines short of memory or disk, or under critical memory pressure, are skipped. The bb server machine keeps a larger memory reserve.
- A notification when a machine stays overloaded, and another when it has recovered.
- Agents are told to run heavy work in a child thread on the machine with the most room, with the steps in the bundled skill. Turn it off with `agentOffload`.
- Offloaded builds go back to a kept worktree (`build-box`) with its packages and caches, and `bb balance plan` and `bb balance record` remember the last builds.
- A **Build boxes** settings section and `bb balance boxes` show what each box uses, when it was last used and the disk left. Unused boxes can be removed daily, weekly or monthly (`buildBoxCleanup`, off by default) or with `bb balance clean`.
- `bb balance status` and the settings section show memory pressure and free disk; `status` also shows swap in use.

## [0.1.0]

First release.

### Added

- A new-thread draft moves to the connected machine with the highest score: preference weight × cores × idle CPU × free memory. A machine you pick by hand stays picked until you send the thread, and a draft that points at a folder on one machine stays on that machine.
- A **Machines** settings section with each machine's live load, its score, the machine chosen right now, and a preference: Prefer, Normal, Less often, or Manual only.
- A `bb balance` command with `status`, `pick` and `prefer`, and a bundled skill that tells agents how to spawn child threads on the least-busy machine.
