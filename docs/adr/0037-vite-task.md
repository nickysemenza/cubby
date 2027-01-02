# ADR 0037: Share CI results and Worker builds through Vite Task

Status: Accepted. Amends [ADR 0009](0009-content-hash-merge-gate.md)
and [ADR 0020](0020-cache-routed-ci.md).

## Decision

Keep `CI passed` as the merge gate on Vite+ Task. Retire routine `push` CI on
`main` (`deploy.yaml` deploys separately; `workflow_dispatch` runs full
diagnostics) and drop `Build Playwright Worker` (Playwright builds via
`vp run build-cf` / `vp run e2e`).

Fingerprint Cargo deps before WASM lookup, share local WASM in
`~/.cache/cubby/wasm-artifacts`, publish contracts from the cached snapshot,
validate restored WASM, and keep native compilation in Apple and Rust Actions
caches. Each test shard keys its own result while keeping failure diagnostics
on GitHub Actions.

## Adaptive PR selection and scheduled main qualification

Routine web PRs run Vitest's built-in `--changed=<base>` across three compact
lanes (`changed-fast`, `changed-browser`, `changed-integration`) alongside four
Playwright shards. Broad edits (shared packages, schemas, migrations, core
server infrastructure, test harness, and build/CI config) fall back to the full
eight-shard Vitest suite. Non-web PRs (such as Apple-only or Rust-only changes)
skip Vitest and Playwright entirely while keeping `Validation and docs` and
their own platform lanes.

A 2-hour scheduled run on `main` executes the full suite whenever `main` has
moved since the last green scheduled or manual full run, qualifying `main`
end-to-end and refreshing main-scoped caches (including `xcode-apple-v9`,
`apple-ffi-output-v2`, and the Vite Task remote cache). The unused
`cubby/local-proof` status fast path is retired. See
[the workflow](../../.github/workflows/ci.yaml) for exact paths.

## Trust and reuse

The [upstream cache](https://github.com/voidzero-dev/vite-plus-remote-cache-cloudflare)
runs on Cloudflare with public reads (including logs); keep secrets, live
evals, and test attachments out. Same-repo PR jobs upload via OIDC; forks read
only. Deploy reads `build-cf` output, builds locally on a miss or 64 MiB (413)
rejection, and sets release identity. Use `VP_REMOTE_CACHE=off` to bypass, or
`pnpm operator policy --namespace cubby --writes off` in the cache checkout to
stop uploads.
