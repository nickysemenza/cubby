# Cubby agent rules

- Follow [session authority](docs/guide/work-queue.md#session-authority). Within permissions, quietly complete proven, uncontested outcomes through Cubby MCP including financial links. Require tested undo covering dependencies. Verify independently.
- Group dry runs for approval before bulk/historical corrections, new authority/policy, Cloudflare/Neon changes or untested undo. Hold conflicts. Reuse scoped approvals across retries.
- Evidence: Cubby → official export/API → Capture or Chrome MCP → `pnpm cubby cdp` → member. Log blockers, continue elsewhere. Bookkeeping blockers are bugs.
- Quiet hours (23:00–07:00 PT) affect unattended crons only.
- Read [Ethos](README.md#ethos). Trace clients. Justify machinery by failures or deduplication.
- Update affected [Pi acceptance gates](docs/guide/pi-acceptance.md) with measured evidence or the missing proof when changing a Pi flow.
- Developers are members. Prefer one setup, contextual recovery and member permissions. Never log out, clear sessions or revoke access.
- Apple: one builder per checkout. Test targets. Report gaps.
- Break contracts alongside generated clients and callers.
- Synthetic tests only for high-risk logic or by request.
- Issues only for deferred code (`kind` + `area:*`). Keep household cleanup private.
- Public content/commits: synthetic only. No household amounts, counts, merchants, names, accounts or shortcodes.
- Use bounded `rg`/reads, absolute paths, `git -C`, `pnpm --dir`; never `cd`.
- Writers report via `<entity>.operator` in `repo/report-bindings.ts` (`docs/guide/operator-inspector.md`).
- Schema/contract changes require `pnpm generate`, `pnpm check`, targeted `pnpm --dir apps/web exec vp test run --project <unit|ui|mcp-contract>` (plus `pnpm apple check lint` for Apple).
- CI notifications only. Verify deployments for requests, failures, risks or runbooks.
- Run `.github/workflows/apple-testflight.yaml` on `main` only after user-facing Apple merges. Verify Apple Developer bundle IDs/provisioning before iOS extensions; use `simslim` and `device_close` before CI/deploy waits (`.agents/skills/verify-cubby/SKILL.md`).

| Rule                                                  | Enforcer                                                                      |
| ----------------------------------------------------- | ----------------------------------------------------------------------------- |
| Render entity shortcodes as `<EntityRefLink />` pills | `cubby/no-raw-entity-shortcode` (`tools/oxlint/cubby/rules/generic-paths.ts`) |
