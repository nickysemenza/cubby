# ADR 0020: Start every Linux lane and let the cache route

Status: Accepted. Supersedes [ADR 0014](0014-path-routed-ci-lanes.md); amends
[ADR 0009](0009-content-hash-merge-gate.md), whose content-hashed Nx cache
still decides whether a started lane reruns.

[ADR 0037](0037-vite-task.md) replaces Nx and changes cache access.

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

- Validation, four Vitest jobs and four Playwright shards start alongside
  `Select checks`. Vitest splits integration tests across three runners.
  The fourth runs the remaining projects together so Chromium and workerd
  each start once. The Nx remote cache replays unchanged tasks.
- `Select checks` filters Rust and Chrome with `dorny/paths-filter` against
  the PR base or the push's `before` commit. Manual runs start every lane.
- PRs and pushes to main generate Apple files, check the generated directories
  and lint Swift on Linux. PRs that touch Apple code or its Rust FFI toolchain
  run the macOS package tests and Safari `.appex` checks; extension web bundle
  inputs verify both Chrome and the Safari bundle build on Linux in the Chrome
  lane. Manual dispatches run all lanes.
- Manual CI also compiles the iOS app, extensions and test targets on the
  same Mac. TestFlight runs independently.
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
- Host tests can pass while the iPhone app fails to compile. Run CI manually
  for iOS build coverage, including changes to generated Swift or Rust bindings
  outside `apps/apple/**`. CI has no nightly run.
