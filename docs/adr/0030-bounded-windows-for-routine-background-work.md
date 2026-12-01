# ADR 0030: Bounded windows for routine background work

Status: Accepted.

This decision replaces the hourly scheduling and recovery policy in
[ADR 0025](0025-radical-simplification-of-background-work.md) and
[ADR 0029](0029-evidence-facts-and-reconcilers.md) for routine background work. Cubby keeps the
durable work, evidence and checkpoints it already owns. Routine work runs in
bounded work windows so Neon can suspend naturally between bursts. Member
requests, work needed to preserve their current freshness, and time-sensitive
deliveries can run outside a window. A first-request cold start is acceptable.

## Scheduling and recovery

Members edit the household’s Pacific-time windows on Background Work. The
defaults open Mail discovery at 7 a.m. and 7 p.m.; the morning opening also
starts daily maintenance. The household Durable Object owns the saved schedule.
An edit names the version the member saw so concurrent edits cannot overwrite
one another. Historical discovery and other
routine work drain while an eligible window has capacity. Start with two
40-minute windows. Add backfill windows or adjust their duration when measured
throughput and spend support it. A window may finish early
when eligible work runs out. A closing window stops admitting routine pages;
work already underway settles at a checkpoint and resumes from saved progress.

A member session can open one bounded window now (`machinery.openWorkWindow`,
at most 40 minutes, Mail discovery openings only). The household schedule
stores it, so routine claims and the opening starts both see it, under its own
occurrence; it ends before the next scheduled window, which keeps its own
start receipt. Opening one while a window already admits routine work adds
nothing. Run-delegated callers cannot open windows.

The same eligibility policy governs claims and future wakes. Routine recovery
and retry deadlines fall in the next eligible window, subject to any later
provider deadline. Mailbox vacancy, Ask settlement and other known progress
events wake eligible dependents. Scheduled invocations and stale routine
permits skip Postgres when their window is closed. Work requested by a member
keeps its priority through continuations. Live claims, uncertain paid outcomes,
funding rules and upstream quotas retain their existing guarantees.

Routine Pass publications poll for the household write gate for up to 15 seconds.
Once admitted, they hold it for at most 1.5 seconds. A member write waits up
to two seconds. The gate precedes business and claim row locks, and nested
writers inherit the transaction's limits. A refused admission preserves the
checkpoint and attempt budget. Snapshot publication retries a smaller batch
from the saved position after a timeout. A singleton that exhausts the holder
budget remains eligible with backoff.

Purchase import preparation infers immutable line roles after checking for a
replay and before acquiring the gate. A refused prepare or commit leaves its
operation ID available for the same request. A prepared file import awaiting
its first commit stays open as Agent work with its original operation IDs. Run finalization reads back the
booking receipt.

Daily image backfill checks cloud and device lanes independently. A lane with
pending jobs and zero successful current-source completions in the preceding
ten minutes pauses admission. The maintenance step records the reason and
Background Work reports which lanes are currently paused.

A running Sweep with a missing, completed or cancelled execution Pass shows
a stale execution reason in Run progress. A due Sweep or one with a live page claim holds its turn. A Sweep with a
future retry or dependency wait lets later Sweeps proceed.

## Cost and throughput

Aim for a Neon bill below $75 per month, with public transfer within the 500 GB
monthly allowance. Evaluate the bill using public transfer, CU-hours and the
other billed resources. Measure active time independently, with a target of at
most two hours in 24 hours without member use and with time-sensitive deliveries
visible in the attribution.

Attribute transfer by branch and workload. Keep scheduling and status queries
on the fields they need, and read retained mail content when the operation uses
it. Eliminate redundant work before increasing local throughput limits. Compare
useful progress, public transfer and CU-hours for the same work.

## Background Work

A dedicated page under Work and a read-only MCP capability expose the same
authorized snapshot. Show current and upcoming windows, work in progress,
the next eligible work, and what each waiting item depends on. Name and link
entities and Runs when their targets are known. Discovery and other work with
unresolved targets show the scope or next step. A time or order that depends on
future data is presented as eligibility. The page fetches on open or on demand
and links to existing controls for retry and approval.
