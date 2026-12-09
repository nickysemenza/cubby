# ADR 0030 · Quiet hours for automatic work

Status: Accepted. [Work queue routing](../guide/work-queue.md#crongate-direct-domain-reconciliation-and-background-jobs) owns drain and crawl execution. [ADR 0036](0036-direct-domain-reconciliation-and-machinery-retirement.md) consolidates quiet-hours enforcement and provider gates onto `CronGateDO`; the quiet-hours policy below stands.

## Decision

Cubby defers new automatic work between 23:00 and 07:00 in America/Los_Angeles.
The Worker and Apple background task check the household wall clock before connecting. Routine work alone must not wake the database overnight.

Member requests run at any hour. The first claim records admission. Its pages, retries,
directly dirtied scopes and required Asks can finish overnight. A member import keeps
its admission through discovery, booking and finalization. Snapshot rebuilds, deriving
Needs you items, import-completion Sweeps, new history selections and mailbox
censuses are independent starts. Their first claim waits until morning.
A routine Run that parks waiting for its Asks releases its admission. Settlement
or recovery can resume that checkpoint at 07:00 Pacific.
A member-admitted Run that stalls on a rate limit, upstream refusal, funding window,
or capacity wait during quiet hours also releases its overnight admission and parks
until 07:00 Pacific (unless a member explicitly restarts it). Provider-backed passes
such as Shop backfill check their Durable Object gate and fetch through a Durable
Object alarm before claiming in Postgres, so gated or refused attempts do not wake
Neon between retries.

Funding resets, provider deadlines and live claims have named deadlines. A
condition only its writer can change parks until that writer acts. Member
writes retain priority.

## Rationale

The household needs Neon to suspend on an idle night and ongoing work to finish.
Pacific civil time keeps admission consistent across daylight saving transitions.
