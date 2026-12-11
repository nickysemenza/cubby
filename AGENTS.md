# Cubby agent rules

- Work hands-off to completion; ask only before changes touching money/financial data, real household data, product policy, or Cloudflare/Neon infrastructure.
- Prefer breaking changes in place over compatibility shims: update contracts, generated clients, and callers together.
- Default to no new tests unless requested or verifying high-risk logic. Use synthetic data only (never real household records or identifiers).
- File issues only for deferred code work; apply a kind and `area:*` label. Keep household data-cleanup backlogs out of GitHub.
- This repo is public: issues, PRs, commits, and comments describe the code gap only. Never include household amounts, totals, counts, merchants, names, accounts, or record shortcodes (`EXP-…`, `FTX-…`); use synthetic examples instead.
- Use bounded `rg` and file reads, absolute paths, `git -C`, and `pnpm --dir`; never `cd`.
- A pipeline that writes records reports its health through that entity's `<entity>.operator` slot, bound in the domain's `repo/report-bindings.ts` (`docs/guide/operator-inspector.md`).
- Run `pnpm generate` after schema or contract edits, then verify with `pnpm check` and targeted `pnpm --dir apps/web exec vitest run --project <unit|ui|mcp-contract>` (plus `pnpm apple check lint` for Apple edits).
- Apple changes: trigger `.github/workflows/apple-testflight.yaml` on `main` after merge only for user-meaningful Apple changes (skip tiny polish right after a build or pure CI/refactor PRs); let CI verify Release builds, and never run a local Xcode Release build solely to verify a CI leg.
- iOS simulator: run with `simslim` to keep memory and CPU low (exact commands in `.agents/skills/verify-cubby/SKILL.md`).

| Rule                                                  | Enforcer                                                                      |
| ----------------------------------------------------- | ----------------------------------------------------------------------------- |
| Render entity shortcodes as `<EntityRefLink />` pills | `cubby/no-raw-entity-shortcode` (`tools/oxlint/cubby/rules/generic-paths.ts`) |
