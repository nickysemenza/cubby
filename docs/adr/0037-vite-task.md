# ADR 0037: Share CI results and Worker builds through Vite Task

Status: Accepted. Amends [ADR 0009](0009-content-hash-merge-gate.md)
and [ADR 0020](0020-cache-routed-ci.md).

## Decision

Keep the existing CI lanes and merge gate. Use the task runner that ships
with Vite+ so we can drop Nx and the custom cache server from this repo.
Run `pnpm exec vp run build-cf` to use the same build as deploy.
Cargo resolves dependencies outside the checkout. Fingerprint them before
looking up WASM. Local WASM builds also share a content-addressed output
directory cache across worktrees under `~/.cache/cubby/wasm-artifacts` so fresh
checkouts avoid recompiling identical modules. Always publish from the cached contract snapshot to repair
edited and missing files. Check restored WASM before use, because a cache
hit once restored a zero-byte module. Leave freshness to the task cache.
Our own stamps on top of it saved one to two seconds per local command and took
3,800 lines, so we removed them. Keep native compilation in the existing Apple
and Rust Actions caches. Run host tests and simulator builds directly.

Each test shard keys its own result. GitHub Actions retains failure
diagnostics on the shard that produced them. Keep those files out of
public storage.

## Trust and reuse

The [upstream cache](https://github.com/voidzero-dev/vite-plus-remote-cache-cloudflare)
runs separately on Cloudflare. Reads are public, including logs. Only cache
outputs safe to publish. Keep deployment credentials, live evaluations and
test attachments out of the cache.

The Worker accepts GitHub OIDC uploads for main pushes and pull requests
targeting main. Forks can read. GitHub withholds write tokens from fork PRs
on this public repository. Same-repository branches, including dependency
updates, can publish before review. Treat that access as permission to
satisfy checks and supply a deployable bundle.

The deploy job reads the same Worker build and sourcemaps as Playwright.
Release identity is set during deploy. A miss or unavailable remote runs
the command locally. The server retains limited history per key and rejects
blobs over 64 MiB, so check upload results when a build repeatedly misses.
Use `VP_REMOTE_CACHE=off` to bypass remote reads and writes. The server
operator can stop publication with `pnpm operator policy --namespace cubby --writes off`
in the separate service checkout.
