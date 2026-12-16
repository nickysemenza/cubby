# Cubby agent rules

- Work hands-off; ask only before money/financial writes, real household writes, product policy, or Cloudflare/Neon infra. Do read-only research first, stage one grouped dry-run for approval, then finish.
- Evidence order: Cubby records → official export/API → `pnpm cubby cdp` (`.agents/skills/record-work/scripts/chrome-cdp-bridge.mjs`; immediate fallback when Chrome MCP is unavailable) → ask member. Record blockers, finish the rest; treat rules blocking truthful books as bugs.
- Quiet hours (23:00–07:00 PT) pause unattended crons only; run user-requested work now.
- For product or architecture choices, read [Ethos and Tenets](README.md#ethos). Trace the existing path across affected clients. Justify new machinery with a concrete failure it prevents or a second current use that removes duplicate code.
- For parallel Apple work, share one build owner per checkout. Verify the changed interaction on the target platform and name any step you could not reach.
- Prefer breaking changes in place over shims: update contracts, generated clients, and callers together.
- Default to no new tests unless requested or verifying high-risk logic. Use synthetic data only.
- File issues only for deferred code work (`kind` + `area:*` labels); keep household cleanups out of GitHub.
- Public repo: issues, PRs, commits, and comments describe code gaps only—never household amounts, counts, merchants, names, accounts, or shortcodes (`EXP-…`, `FTX-…`); use synthetic examples.
- Use bounded `rg`/reads, absolute paths, `git -C`, and `pnpm --dir`; never `cd`.
- Writing pipelines report health via `<entity>.operator` in `repo/report-bindings.ts` (`docs/guide/operator-inspector.md`).
- Run `pnpm generate` after schema/contract edits, then `pnpm check` and targeted `pnpm --dir apps/web exec vp test run --project <unit|ui|mcp-contract>` (plus `pnpm apple check lint` for Apple).
- Trigger `.github/workflows/apple-testflight.yaml` on `main` after merge only for user-meaningful Apple changes; let CI verify Release builds. Verify bundle IDs/provisioning in Apple Developer before adding iOS extensions; use `simslim` and release locked simulators (`device_close`) before CI/deploy waits (`.agents/skills/verify-cubby/SKILL.md`).

| Rule                                                  | Enforcer                                                                      |
| ----------------------------------------------------- | ----------------------------------------------------------------------------- |
| Render entity shortcodes as `<EntityRefLink />` pills | `cubby/no-raw-entity-shortcode` (`tools/oxlint/cubby/rules/generic-paths.ts`) |
