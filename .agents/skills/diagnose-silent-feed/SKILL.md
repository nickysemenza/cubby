---
name: diagnose-silent-feed
description: Investigate missing mail, Shop orders, bank imports or calendar updates when a household feed appears quiet.
---

# Diagnose a silent feed

1. Read `machinery_read.health_digest` and `machinery_read.scheduled_jobs` (batched via Code Mode or `pnpm cubby call --batch`). Check `meta.computedAt`, `meta.quietHoursActive`, daytime cadence windows, and provider gate wait reasons. From 11 PM to 7 AM Pacific, unattended crons pause while user-requested checks run immediately; report the retained observation time and next daytime check (null means no retained reading).
2. During daytime, compare the last observation with expected cadence via `observability_read.sources_overview` and `/system/sources`. Distinguish a paused mailbox, completed empty window, rate-limited Shop window, and true coverage gap. Calendar updates arrive on demand.
3. Separate retained evidence from reconciliation: trace arrived evidence via `entity_graph_read({ action: "trace", input: { entity, id } })` (or `work.capture_convergence` for retailer waves). Identify the last recorded step, `lifecycleDisposition` (e.g. `cancelled`), and missing link. For CalDAV, report publication time; device receipt needs device evidence.
4. Check `machinery_read.background_work`, `machinery_read.needs_you`, and `/system/pipelines` for active Runs, queued scopes, retries, or member requests. Report the source, last observation, wait reason, next action, and owner.
