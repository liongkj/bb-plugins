# Changelog

## [0.1.0]

First release.

### Added

- A new-thread draft moves to the connected machine with the highest score: preference weight × cores × idle CPU × free memory. A machine you pick by hand stays picked until you send the thread, and a draft that points at a folder on one machine stays on that machine.
- A **Machines** settings section with each machine's live load, its score, the machine chosen right now, and a preference: Prefer, Normal, Less often, or Manual only.
- A `bb balance` command with `status`, `pick` and `prefer`, and a bundled skill that tells agents how to spawn child threads on the least-busy machine.
