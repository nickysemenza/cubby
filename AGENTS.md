# Cubby agent rules

- Follow [session authority](docs/guide/work-queue.md#session-authority). Quietly complete authorized, proven outcomes through Cubby MCP, including financial links. Require dependency-tested undo. Verify independently.
- Bulk/historical corrections with tested undo need no approval: dry-run, apply a sample, read back, finish, report. Ask before new authority/policy, Cloudflare/Neon changes or untested undo. Hold conflicts. One approval covers that kind of write for the session.
- Evidence: Cubby → official export/API → Capture or Chrome MCP → `pnpm cubby cdp` → member. Log blockers, continue elsewhere. Bookkeeping blockers are bugs.
- Quiet hours (23:00–07:00 PT) cover unattended crons only.
- Read [Ethos](README.md#ethos) and [Gold standards](docs/guide/gold-standards.md). Trace clients. Justify machinery by failures or deduplication.
- Pi changes require [measurements or proof gaps](docs/guide/pi-acceptance.md).
- Developers share member setup, recovery and permissions. Never log out, clear sessions or revoke access.
- Apple: one builder per checkout. Test targets. Report gaps.
- Break contracts alongside generated clients and callers.
- Synthetic tests only for high-risk logic or by request.
- Issues only for deferred code (`kind` + `area:*`). Keep household cleanup private.
- Public content/commits: synthetic only. No household amounts, counts, merchants, names, accounts or shortcodes.
- Use bounded `rg`/reads, absolute paths, `git -C`, `pnpm --dir`; never `cd`.
- Writers report via `<entity>.operator` in `repo/report-bindings.ts` (`docs/guide/operator-inspector.md`).
- Schema/contract changes require `pnpm generate`, `pnpm check`, targeted `vp test run --project <unit|ui|mcp-contract>` (plus `pnpm apple check lint` for Apple).
- CI notifications only. Verify deploys for requests, failures, risks or runbooks.
- Run `apple-testflight.yaml` on `main` only after user-facing Apple merges. Verify Apple bundle IDs/provisioning before iOS extensions; use `simslim` and `device_close` before CI/deploy waits (`.agents/skills/verify-cubby/SKILL.md`).
- Render shortcodes as `<EntityRefLink />` pills (`cubby/no-raw-entity-shortcode`).
