---
name: cubby-triage
description: Run the weekly Cubby ops triage covering Sentry root-cause grouping, live production sanity checks, and Work queue burn-down.
---

# Cubby weekly triage

Run this read-only weekly operations loop against live Cubby before proposing fixes or data repairs. Ask before mutating real household records, financial data, or Sentry issue states unless the user authorized that write.

## 1. Release and quiet-hours check

1. Call `cubby_maintenance_read` with `{ action: "runtime", input: {} }` through `nicky-mcp`. Record `release.commit`, `worker.deployedAt`, `bindings`, and `clock.quietHoursActive`.
2. Compare `release.commit` against `origin/main` and inspect recent deploys and tickets:

   ```sh
   gh run list --workflow deploy.yaml --limit 5
   gh issue list --state open --limit 30
   ```

3. If `clock.quietHoursActive` is `true` (23:00 to 07:00 Pacific, when unattended crons pause so Neon sleeps), skip unsolicited Neon SQL checks during routine sweeps unless investigating an active outage or running work the member explicitly requested now.

## 2. Sentry triage grouped by root cause

Follow the project IDs and saved views in [docs/runbooks/sentry-triage.md](../../../docs/runbooks/sentry-triage.md) (`nicky-semenza`, projects `cubby` and `cubby-apple`).

1. Query `nicky-mcp` with `sentry_search_issues` (`is:unresolved` across `cubby` and `cubby-apple`), `sentry_find_releases`, and `sentry_find_dropped_events`.
2. Inspect representative events with `sentry_get_issue_details` and `sentry_get_event_stacktrace` so related issues collapse into one root cause (shared stack frame, Cloudflare binding, upstream provider, or migration).
3. For each root-cause group, record issue count, event volume, affected releases, linked GitHub ticket (or `unlinked`), and one disposition: fix now, link to existing GitHub issue, open new GitHub issue, or resolve after verifying the fix live.

## 3. Live production UI and data sanity sweep

1. Run the read-only live production checks in [verify-cubby](../verify-cubby/SKILL.md) against `https://cubby.nickysemenza.com` using T3 preview browser for Today (`/`), Search (`/search`), Needs you (`/work`), and Pipelines (`/system/pipelines`). Close verification tabs when finished.
2. Read live operational telemetry through `nicky-mcp`:
   - `cubby_activity_read`: `status`, `diagnostics`, and `report` with `{ countsOnly: true }`.
   - `cubby_observability_read`: `sources_overview`, `quality_overview`, and `noc_topology`.
   - `cubby_maintenance_read`: `inspector_health`.
3. Outside quiet hours, call `neon_list_slow_queries` and `neon_inspect_database` through `nicky-mcp` on the Cubby Neon project to flag slow queries or table bloat.
4. For Durable Object SQLite anomalies, follow [docs/runbooks/durable-object-sql.md](../../../docs/runbooks/durable-object-sql.md) with `pnpm do-sql`.
5. For quiet mail, Shop, bank, or calendar feeds, follow [diagnose-silent-feed](../diagnose-silent-feed/SKILL.md).

## 4. Work and Needs-You burn-down check

Follow [docs/guide/work-queue.md](../../../docs/guide/work-queue.md) and [docs/guide/burn-down.md](../../../docs/guide/burn-down.md).

1. Read current queue counts through `nicky-mcp`:
   - `cubby_machinery_read`: `needs_you`, `background_work`, `scheduled_jobs`, and `health_digest`.
   - `cubby_entity_read`: `list` on `product`, `vendor`, `purchase`, and `expense` with each entity's `research-queue` saved view.
   - `cubby_work`: `retailer_shortlist`.
2. Classify open items into three buckets:
   - **Stuck background work or failed Runs.** Inspect cause in `cubby_activity_read` (`diagnostics`) and `/system/pipelines`. Retry only after identifying the root cause.
   - **Agent-resolvable gaps and missing order paperwork.** Delegate execution to [record-work](../record-work/SKILL.md) or [purchase-import](../purchase-import/SKILL.md).
   - **Member-only Needs you choices.** Group duplicates, settlement conflicts, and identity ambiguity by cause and count so the member can settle batches with standing answers.

## 5. GitHub Inbox empty

1. Read Cubby Project `Inbox` items (`gh project item-list 2 --owner nickysemenza --limit 500 --format json`) and propose one action each: `Next`, `Later`, or close.
2. Enforce caps (`Now <= 5`, `Next <= 15`) and verify every open issue has one kind label (`bug`, `maintenance`, `ops`, `feature`) and `area:*`.
3. Flag `Later` issues untouched 60+ days to close as not planned.

## 6. Triage summary

End with one concise report containing five sections:

1. **Live health.** Deployed commit, quiet-hours status, UI sweep result, and Neon or integrity flags.
2. **Sentry root-cause groups.** Table of cause, issue count, events, release, GitHub link, and disposition.
3. **Work and Needs-You burn-down.** Counts for stuck items, agent-resolvable gaps, retailer shortlist, and member-only Needs you causes.
4. **GitHub Inbox.** One-line disposition per `Inbox` issue and expired `Later` items.
5. **Ranked next actions.** Ordered list from highest to lowest payoff, naming the owning fix or follow-up skill.
