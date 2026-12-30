# ADR 0046: Single Worker with structural lazy entity and table seams

Status: Accepted December 30, 2026.

Cubby split background jobs and `/api/mcp*` onto a second Worker (`cubby-background`) running the exact same 3,007-module bundle before `new_module_registry` landed. Production telemetry proved `new_module_registry` eliminated all memory resets and cut startup heap 7.5× (60.7 → 8.1 MiB), whereas the second Worker fragmented isolate warmth, increased queue cold starts 2.8–3.4×, and introduced two-phase deploy version-skew hazards. Meanwhile, ~1.27 s cold first-call CPU came from monolithic static barrels (`entity-kernel-runtime.gen.ts` importing all 39 entity repos, `db/schema.ts` imported by 1,155 files, 10,281 eager top-level Zod builder calls, and `agent-auth.ts` leaking `db/schema` into cold MCP `tools/list`).

We consolidate `cubby-background` back into the single `cubby` Worker (using same-Worker placed-fetch for queue batches because Cloudflare placement applies only to `fetch()`), and replace monolithic static closures with lazy per-entity `EntityRuntime` loading (resolved before acquiring transaction locks), per-domain table modules separated from `defineRelations()`, lazy generated Zod schemas, and pure-JWT delegation verification decoupled from `db/schema`.

## Considered Options

- **Keep two Workers with a separate thin `cubby-background` entrypoint**: retains two-phase deploy skew and split isolate pools for a two-person household whose OOMs were already solved by `new_module_registry`.
- **Replace Better Auth on MCP auth with custom WebCrypto JWKS verification**: rejected to keep one canonical auth implementation; splitting pure-JWT delegation out of `agent-auth.ts` and memoizing unpacked catalog bytes eliminates the dominant cold `tools/list` tax without diverging auth stacks.
- **Move Pi turn execution out of `PurchaseImportRunAgent` Durable Object**: rejected for now because `PurchaseImportRunAgent` relies on Cloudflare Agents SDK synchronous SQLite transactions for transcript persistence, crash recovery, retirement fencing, `env.LOADER`, and alarm scheduling; optimize via coarser batched reads instead.

## Consequences

- Web, MCP, and placed queue invocations share one warm isolate pool in `aws:us-west-2` with single-phase deploys.
- Post-build closure verification (`check-server-closure.ts`) and the prebuilt static MCP catalog remain in place to guard against bundled leaks and preserve protocol compatibility.
