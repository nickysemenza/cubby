# Cubby agent rules

- Work autonomously. Before household, financial, product policy or Cloudflare/Neon infrastructure writes, research read-only and get grouped dry-run approval. Then finish.
- Evidence: Cubby → official export/API → Capture native inspection or Chrome MCP → `pnpm cubby cdp` → member. Log blockers, continue elsewhere. Flag bookkeeping blockers as bugs.
- Quiet hours (23:00–07:00 PT) pause unattended crons only. Run requests now.
- Read [Ethos and Tenets](README.md#ethos). Trace affected clients. Justify machinery with concrete failures or duplication removed.
- The developer is a household member. Count maintenance as user effort. Prefer one setup and in-context recovery. Preserve member permissions.
- Apple: one build owner per checkout. Exercise changes on target platforms. Report untested steps.
- Break contracts in place with generated clients and callers.
- Synthetic tests only for high-risk logic or by request.
- Issues only for deferred code (`kind` + `area:*`). Keep household cleanup private.
- Public content and commits: synthetic examples only. Never expose household amounts, counts, merchants, names, accounts or shortcodes.
- Use bounded `rg`/reads, absolute paths, `git -C`, and `pnpm --dir`; never `cd`.
- Writing pipelines report health via `<entity>.operator` in `repo/report-bindings.ts` (`docs/guide/operator-inspector.md`).
- Run `pnpm generate` after schema/contract edits, then `pnpm check` and targeted `pnpm --dir apps/web exec vp test run --project <unit|ui|mcp-contract>` (plus `pnpm apple check lint` for Apple).
- Use CI notifications instead of polling. Skip routine post-merge and deployment checks unless requested, a check fails, or a specific production risk or runbook calls for verification. Check only the affected behavior.
- Run `.github/workflows/apple-testflight.yaml` on `main` after merging user-facing Apple changes only. CI verifies Release builds. Verify bundle IDs/provisioning in Apple Developer before adding iOS extensions; use `simslim` and release locked simulators (`device_close`) before CI/deploy waits (`.agents/skills/verify-cubby/SKILL.md`).

| Rule                                                  | Enforcer                                                                      |
| ----------------------------------------------------- | ----------------------------------------------------------------------------- |
| Render entity shortcodes as `<EntityRefLink />` pills | `cubby/no-raw-entity-shortcode` (`tools/oxlint/cubby/rules/generic-paths.ts`) |
