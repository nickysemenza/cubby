# Cubby agent rules

- Work autonomously. For financial or household writes, product policy or Cloudflare/Neon infrastructure, research read-only, get one grouped dry-run approval, then finish.
- Evidence: Cubby → official export/API → Cubby Capture native inspection or Chrome MCP → `pnpm cubby cdp` when deeper inspection is needed → member. Record blockers, continue elsewhere. Flag barriers to truthful books as bugs.
- Quiet hours (23:00–07:00 PT) pause unattended crons only. Run requests now.
- Product and architecture: read [Ethos and Tenets](README.md#ethos). Trace affected clients. New machinery must prevent a concrete failure or remove duplication across existing uses.
- The developer uses Cubby at home. Count setup, diagnosis and recovery in the cost of a feature. Prefer one installed client with evidence and repair close to the affected record. Verify the real household path and preserve each member’s permissions.
- Apple: one build owner per checkout. Exercise changed interactions on target platforms and report unreached steps.
- Break contracts in place. Update generated clients and callers together.
- Add tests only by request or for high-risk logic. Use synthetic data.
- File issues only for deferred code (`kind` + `area:*`). Keep household cleanup private.
- Public issues, PRs, commits and comments describe code with synthetic examples. Never expose household amounts, counts, merchants, names, accounts or shortcodes.
- Use bounded `rg`/reads, absolute paths, `git -C`, and `pnpm --dir`; never `cd`.
- Writing pipelines report health via `<entity>.operator` in `repo/report-bindings.ts` (`docs/guide/operator-inspector.md`).
- Run `pnpm generate` after schema/contract edits, then `pnpm check` and targeted `pnpm --dir apps/web exec vp test run --project <unit|ui|mcp-contract>` (plus `pnpm apple check lint` for Apple).
- Trigger `.github/workflows/apple-testflight.yaml` on `main` after merge only for user-meaningful Apple changes; let CI verify Release builds. Verify bundle IDs/provisioning in Apple Developer before adding iOS extensions; use `simslim` and release locked simulators (`device_close`) before CI/deploy waits (`.agents/skills/verify-cubby/SKILL.md`).

| Rule                                                  | Enforcer                                                                      |
| ----------------------------------------------------- | ----------------------------------------------------------------------------- |
| Render entity shortcodes as `<EntityRefLink />` pills | `cubby/no-raw-entity-shortcode` (`tools/oxlint/cubby/rules/generic-paths.ts`) |
