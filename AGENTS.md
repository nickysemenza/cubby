# Cubby agent rules

- Work hands-off to completion; ask only before changes touching money/financial data, real household data, product policy, or Cloudflare/Neon infrastructure.
- Prefer breaking changes in place over compatibility shims: update contracts, generated clients, and callers together.
- Default to no new tests unless requested or verifying high-risk logic. Use synthetic data only (never real household records or identifiers).
- File a GitHub issue only for work that will not start in the current session. Apply 1 kind label (`bug`, `maintenance`, `ops`, `feature`) and 1 to 2 `area:*` labels; Project #2 sets `Status` (`Inbox` on add, `Done` on close) and keeps `Now <= 5`, `Next <= 15`.
- Use bounded `rg` and file reads, absolute paths, `git -C`, and `pnpm --dir`; never `cd`.
- Run `pnpm generate` after schema or contract edits, then verify with `pnpm exec oxlint .`, `pnpm --dir apps/web run typecheck:app`, `pnpm exec oxfmt --check <files>`, and targeted `pnpm --dir apps/web exec vitest run --project <unit|ui|mcp-contract>` (plus `pnpm apple check lint` for Apple edits).

| Rule                                                     | Enforcer                                                                                                         |
| -------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| Render entity shortcodes as `<EntityRefLink />` pills    | `cubby/no-raw-entity-shortcode` (`tools/oxlint/cubby/rules/generic-paths.ts`)                                    |
| Refuse unapplied member/agent edits after `reconcileNow` | `reconcileMemberMutation()` (`apps/web/src/server/kernel/api.ts`) + `cubby/no-unchecked-reconcile-now`           |
| Filter merged rows when reading `RecordKey`              | `activeRecordKeySql()` (`apps/web/src/server/db/helpers/record-key.ts`) + `cubby/require-live-record-key-filter` |
