# ADR 0020: Start every Linux lane and let the cache route

Status: Accepted. Supersedes [ADR 0014](0014-path-routed-ci-lanes.md); amends
[ADR 0009](0009-content-hash-merge-gate.md), whose content-hashed Nx cache
still decides whether a started lane reruns.

## Context

ADR 0014 generated a 217-line path filter from every lane's Nx inputs
(`scripts/ci-lanes.ts`), kept it in sync with a drift test built on a private
Nx API, and routed lanes from a diff against the last policy-verified green
`main` run. The generated groups overlapped because generator inputs reach
almost every lane.

The Apple lanes keyed an observed Mac environment. `xcodebuild -version -sdk`
lists SDK symlinks in filesystem order and `xcrun swift --version` writes to
stderr, which Nx also hashes, so the same inputs produced one of two keys on a
Mac (63 hits and 50 rebuilds that day) and never matched the Linux probe's key
(0 of 67 probes hit). A server-only change could therefore queue a macOS build.

## Decision

- Validation and four shards each of Vitest and Playwright start alongside
  `Select checks`. The Nx remote cache replays unchanged tasks.
- `Select checks` filters Rust and Chrome with `dorny/paths-filter` against
  the PR base or the push's `before` commit. Nightly and manual runs start
  every lane.
- PRs generate Apple files and lint Swift on Linux. They skip macOS even
  when Swift changes. On main, Linux hashes the native source tree, build
  inputs and generated files. Only a successful Apple job on main records
  that fingerprint. A missing or mismatched record runs both checks. This
  covers generator changes and merges whose pending CI runs were superseded.
- Host tests and simulator compilation share one Mac and one compiler
  cache. TestFlight waits for `CI passed` on the planned main commit before
  starting either archive.
- Journeys move to `journeys.yaml`, triggered by a label or a dispatch, outside
  the merge gate.
- One required check, `CI passed`, accepts a skip only for an unselected lane.

## Considered options

- **Keep the generated filter**: about 1,000 lines of generator, tests and
  policy for roughly four distinct outcomes.
- **Nx `affected` in `Plan`**: needs an install in `Plan` and maps projects,
  not jobs; root files route as coarsely as hand-written globs.
- **Observe the toolchain deterministically**: still needs a Mac job before
  every Linux probe, costing a macOS queue slot on each Apple-lane run.

## Consequences

- A docs-only PR starts every Linux lane; each replays from the cache after
  about a minute of setup.
- Native compile and host test failures can reach main. The main run reports
  them and blocks TestFlight for that commit. Web deployment remains independent.
- A cache eviction costs an extra Mac build. Nightly and manual checks always
  run against the runner's current toolchain.
