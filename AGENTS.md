# Cubby agent rules

- Work hands-off to completion; ask only before money/financial writes, real household data writes, product policy, or Cloudflare/Neon infra. Do all read-only research first, stage one grouped dry-run for one approval, then finish without re-asking.
- Evidence order: Cubby records → official export/API → signed-in browser via `pnpm cubby cdp` (`.agents/skills/record-work/scripts/chrome-cdp-bridge.mjs`) → ask member. Record blockers, finish the rest, and treat any rule blocking truthful books as a bug.
- When Chrome MCP is unavailable, switch to `pnpm cubby cdp` (`chrome-cdp-bridge.mjs`) immediately instead of retrying or stopping.
- Quiet hours (23:00–07:00 PT) pause unattended crons only; run user-requested work now.
- Prefer breaking changes in place over compatibility shims: update contracts, generated clients, and callers together.
- Default to no new tests unless requested or verifying high-risk logic. Use synthetic data only.
- File issues only for deferred code work with kind + `area:*` labels; keep household cleanups out of GitHub.
- Public repo: issues, PRs, commits, and comments describe code gaps only. Never include household amounts, totals, counts, merchants, names, accounts, or shortcodes (`EXP-…`, `FTX-…`); use synthetic examples.
- Use bounded `rg`/reads, absolute paths, `git -C`, and `pnpm --dir`; never `cd`.
- Pipelines writing records report health via `<entity>.operator` in `repo/report-bindings.ts` (`docs/guide/operator-inspector.md`).
- Run `pnpm generate` after schema/contract edits, then `pnpm check` and targeted `pnpm --dir apps/web exec vp test run --project <unit|ui|mcp-contract>` (plus `pnpm apple check lint` for Apple).
- Trigger `.github/workflows/apple-testflight.yaml` on `main` after merge only for user-meaningful Apple changes; let CI verify Release builds. Use `simslim` for iOS simulator (`.agents/skills/verify-cubby/SKILL.md`).
- Before adding an iOS extension target, verify its bundle ID and provisioning profile exist in Apple Developer. Release a locked simulator (`device_close`) before waiting on CI or deploys.

| Rule                                                  | Enforcer                                                                      |
| ----------------------------------------------------- | ----------------------------------------------------------------------------- |
| Render entity shortcodes as `<EntityRefLink />` pills | `cubby/no-raw-entity-shortcode` (`tools/oxlint/cubby/rules/generic-paths.ts`) |
