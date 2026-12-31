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

## Trusted local proof

For owner PRs in this repo, CI reads the latest `cubby/local-proof` status on
the head commit. The owner must have recorded success against the current
base SHA, and the head must include that base. Missing proof, forks, unknown
paths, browser infrastructure changes and manual runs get the full suite.

With proof, most changes run five Playwright specs on one Linux runner. Shared
server, schema, migration and financial changes still run hosted validation and
Vitest. Leaf changes can reuse local results for both. Platform checks remain
independent. See [the workflow](../../.github/workflows/ci.yaml) for exact paths.

Run affected integration and platform checks first. Then run this block from
a clean feature branch before opening or updating the PR.

```sh
(
  set -euo pipefail
  git fetch origin main
  BASE_SHA="$(git rev-parse origin/main)"
  HEAD_SHA="$(git rev-parse HEAD)"
  git merge-base --is-ancestor "$BASE_SHA" "$HEAD_SHA"
  pnpm check:clean
  pnpm check
  pnpm --filter @cubby/web types:check
  bash apps/apple/tooling/apple-check.sh lint
  node apps/apple/tooling/apple-release.ts hash-generated
  pnpm --dir apps/web exec vp test run --project scripts
  pnpm --dir apps/web exec vp test run --project unit --project ui --changed=origin/main --passWithNoTests
  pnpm check:clean
  [[ "$(git rev-parse HEAD)" == "$HEAD_SHA" ]]
  git push -u origin HEAD
  gh api "repos/{owner}/{repo}/statuses/${HEAD_SHA}" \
    -f state=success -f context="cubby/local-proof" -f description="base=${BASE_SHA}"
)
```

Open the PR after the status posts. On subsequent pushes CI may start before
the status lands. Let the full run finish in that case. A later status affects
future runs only.

## Trust and reuse

The [upstream cache](https://github.com/voidzero-dev/vite-plus-remote-cache-cloudflare)
runs on Cloudflare with public reads (including logs); keep secrets, live
evals, and test attachments out. Same-repo PR jobs upload via OIDC; forks read
only. Deploy reads `build-cf` output, builds locally on a miss or 64 MiB (413)
rejection, and sets release identity. Use `VP_REMOTE_CACHE=off` to bypass, or
`pnpm operator policy --namespace cubby --writes off` in the cache checkout to
stop uploads.
