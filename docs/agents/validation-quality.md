# Quality and local diagnostics

Repository-owned modules are imported through their `~/server/...` aliases.
Relative imports from server composition bypass the generated declaration
mapping and pull implementations into the server check. Fix the import rather
than weakening the boundary guard.
Declaration boundaries own explicit public signatures. Exporting `typeof` an
implementation function makes its emitted declaration import that implementation
into the consuming compiler program.

`pnpm typecheck:web` checks web app code for web-only work; it leaves out
tests and test tooling. When tests or test tooling change,
include `pnpm typecheck` as an affected check: passing Vitest does not
prove those files typecheck. This checks the full program that `pnpm check` and
CI run. `typecheck:web` also skips the repository-program boundary check
(`tooling/typecheck-repositories.ts`): run `pnpm typecheck` when a change adds
imports to a server module, because a repository-owned module must not reach
server composition such as `db/helpers/related.ts` or the schema. Tests use the configured TypeScript libraries; runtime support for an
API does not establish that the configured libraries expose it.
Typecheck locally only through these entry points, or
`node scripts/tsc.ts --noEmit -p <tsconfig>` for one project: they ready
generation and WASM and select tsrs ([typechecking](../development.md#typechecking)).
Never run `tsc`, `pnpm exec tsc` or tsgo directly; local and CI checks use tsrs.
Within one checkout, run entry points that can regenerate artifacts sequentially.
Generation replaces and prunes shared outputs; overlapping entry points can
remove a route or schema while another generator or compiler reads it.
There is no machine-wide typecheck queue. Preserve incremental
build-info within a checkout, reuse unchanged results, and coordinate heavy
checks across sessions because cold typechecks can consume substantial memory.
The root `package.json` owns each static-check command composition.

When removing callers or changing exports, include Knip's unused-export check;
the files/dependencies-only `knip:production` command cannot establish export readiness.
The `knip` gate also runs `pnpm knip:production`, which fails on a file or
dependency the production graph never reaches. A script invoked only by a hook,
CI, or package script needs a `!` entry in `knip.json`; a test seam (fixture,
mock, harness) belongs in the negated `project` patterns. Name reusable test
fixtures `*.fixtures.ts` or `*.fixtures.tsx` to match the existing exclusion;
do not add production entry points or per-file ignores for test-only modules.
Knip needs the generated outputs: without the
[Rust toolchain](../local-development.md#toolchain) the `knip` target and a bare
`knip` both exit with the missing tool and `PATH` instead of an unused-files
report.
Running Knip with `--cache` before `packages/wasm` exists poisons
`node_modules/.cache/knip` ("Unresolved imports …recipebridge_bg.js" on every
later run); delete that cache directory.
Scoped lint tests temporarily write under `apps/web/src/server/.lint-fixture-*`
so path-sensitive rules execute. Knip excludes only that disposable directory
pattern because its scan runs concurrently with those tests; lint still checks
the fixtures and removes them afterward. Persisted sampled-path regressions
select their path explicitly through the existing service ports, including
legacy/resumed preparation and target execution. Keep that policy consistent
through every transition rather than falling back to production UUID sampling.

`pnpm verify:local` runs the clean-tree full graph sequentially. Its target
order is not dependency order; Nx supplies generation and build prerequisites.
`pnpm verify:local:full` sets `NX_SKIP_NX_CACHE=true`. Verifier entrypoints
disable the Nx daemon. Stop only processes this task started; use `pnpm exec nx
reset` after interrupting its own interactive Nx work.

Merge-gate targets key on the broad `gate` input in `nx.json`, so a cached pass
is reused only for identical non-documentation content and toolchain. A target
that starts reading something outside that set (an ignored file, Markdown, an
environment variable, a tool outside the workspace) must add it to its inputs,
or a cached pass can hide a regression ([CI](../ci.md#cache-keys-and-the-remote-cache)).

Oxlint's project rules protect unsafe identifier boundaries and soft-delete
filters. The record-set query rule requires array-backed requested relations;
its baseline is empty and may only shrink. The SQL vocabulary rule reads every schema enum, including diagnostic
fixture enums outside database declarations: adding a value can expose literals
in otherwise unchanged consumers. Run the full lint gate after adding any schema
enum value and shrink its baseline when replacing existing literals. Keep
constraint-focused one-line local exceptions. Oxfmt owns
maintained source, CSS, Markdown, MDX, YAML, and TOML; generated files,
the pnpm lockfile, and vendored/build output remain excluded. Do not weaken a
gate to accommodate a change.

Lint policy the exceptions follow:

- `complexity` allows 50; a function above that keeps a one-line disable
  naming why its branches belong together.
- `anti-slop/no-unknown-parameters` checks exported signatures only (module
  boundaries); private helpers, callbacks, and test files may take `unknown`.
- `anti-slop/require-safety-comment-for-type-assertion` needs a `SAFETY:`
  comment on every assertion except `as const`, narrowing to literal types
  (`as "open" | "closed"`), and test files. `as never`, `as unknown as`, and
  other widening casts always need one.
- `vitest/no-conditional-expect` stays on. For conditional expected output,
  construct the expected data and assert once, keeping asymmetric matchers
  outside branches. To narrow a result, assert the discriminant, then return
  early instead of wrapping expectations in a branch:

  ```ts
  expect(result.isOk()).toBe(true);
  if (!result.isOk()) return;
  expect(result.value.unit).toBe("$");
  ```

Generated app output is never committed, except the Claude plugin wrappers
(see [MCP](mcp.md)).
`pnpm install`, `build`, `typecheck` and
every test entry point run `scripts/ensure.ts generate`, which runs the
Nx-cached `cubby-checks:generate` target (a hit also restores missing output);
`pnpm generate` forces a run. Cache restores are pruned against the artifact
manifest, including wholly retired output directories, before consumers read
generated sources. The same generation emits the direct native contract and
plain Swift models; host codec tests validate their wire behavior. The UniFFI
shim is built by `apps/apple/scripts/build-rust.sh`.

When changing compiled entity declaration shapes, run the affected compiler
contracts in `apps/web/tooling/entity-generator.unit.test.ts` as well as the
consumer regression. Successful generation does not check existing exact-shape
expectations.

Browser and component-test traps live in [test tiers](validation-tests.md).
