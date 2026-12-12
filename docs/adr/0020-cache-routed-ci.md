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
- `Select checks` filters Rust and Apple jobs with inline
  `dorny/paths-filter` groups against the PR base or the push's `before`
  commit. Nightly and manual runs start both. Native changes always run Apple.
  For every other PR, Linux compares the generated Apple files against the
  exact base commit. This covers new generator inputs without a second path
  filter. Validation on main caches the hash after successful generation.
  On a miss, Linux regenerates the base in a temporary directory using its
  own lockfile and the shared Nx cache. Changed or unverifiable inputs run
  Apple. When only the contents of the bundled operation catalog, entity
  manifest or native coverage JSON change, the host tests check the resources
  and CI skips simulator compilation. A new, missing or renamed file still
  triggers both checks. Missing generated directories fail the PR before upload.
- Host tests and simulator compilation share one Mac and one compiler
  cache per run, leaving capacity for concurrent PRs and releases.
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
- Diffing against the PR base can skip the Rust or Apple lane on a PR whose
  base never passed them; the nightly run and the next lane-touching change
  catch that.
- Concurrent merges can cost an extra Linux generation pass while the base
  hash is pending. The PR never waits for main CI to finish.
- Selected Apple checks run against the runner's current toolchain.
