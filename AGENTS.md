# Cubby agent rules

- Work autonomously. Before household, financial, policy or Cloudflare/Neon writes, research read-only and get grouped dry-run approval. Carry approval through implementation, retries and verification. Ask again only when the scope changes.
- Evidence: Cubby → official export/API → Capture inspection or Chrome MCP → `pnpm cubby cdp` → member. Log blockers, continue elsewhere; flag bookkeeping blockers as bugs.
- Quiet hours (23:00–07:00 PT) pause unattended crons only; run requests now.
- Read [Ethos and Tenets](README.md#ethos). Trace clients. Justify machinery by failures or removed duplication.
- Developers are members. Upkeep costs user time. Prefer one setup, in-context recovery and member permissions. Never log out, clear sessions or revoke access during development or cleanup.
- Apple: one builder per checkout. Test target platforms. Report gaps.
- Break contracts in place with generated clients and callers.
- Synthetic tests only for high-risk logic or by request.
- Issues only for deferred code (`kind` + `area:*`); keep household cleanup private.
- Public content/commits: synthetic examples only; never expose household amounts, counts, merchants, names, accounts or shortcodes.
- Use bounded `rg`/reads, absolute paths, `git -C`, `pnpm --dir`; never `cd`.
- Writing pipelines report health via `<entity>.operator` in `repo/report-bindings.ts` (`docs/guide/operator-inspector.md`).
- After schema/contract edits run `pnpm generate`, `pnpm check`, targeted `pnpm --dir apps/web exec vp test run --project <unit|ui|mcp-contract>` (plus `pnpm apple check lint` for Apple).
- Use CI notifications. Never poll. Verify affected deployments only for requests, failures, risks or runbooks.
- Run `.github/workflows/apple-testflight.yaml` on `main` only after user-facing Apple merges (CI verifies Release). Verify Apple Developer bundle IDs/provisioning before iOS extensions; use `simslim` and `device_close` before CI/deploy waits (`.agents/skills/verify-cubby/SKILL.md`).

| Rule                                                  | Enforcer                                                                      |
| ----------------------------------------------------- | ----------------------------------------------------------------------------- |
| Render entity shortcodes as `<EntityRefLink />` pills | `cubby/no-raw-entity-shortcode` (`tools/oxlint/cubby/rules/generic-paths.ts`) |
