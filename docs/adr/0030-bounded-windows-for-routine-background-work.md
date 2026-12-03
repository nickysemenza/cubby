# ADR 0030 · Quiet hours for automatic work

Status: Accepted. [Kernel work](../jobs.md#wakes-and-progress) owns drain and crawl execution.

## Decision

Cubby defers new automatic work between 23:00 and 07:00 in America/Los_Angeles.
The Worker and Apple background task check the household wall clock before connecting. Routine work alone must not wake the database overnight. A Pi cohort finishes its active provider turn and parks before the next send.

Member requests run at any hour. The first claim records admission. Its pages, retries,
directly dirtied scopes and required Asks can finish overnight. A member import keeps
its admission through discovery, booking and finalization. Snapshot rebuilds, deriving
Needs you items, import-completion Sweeps, new history selections and mailbox
censuses are independent starts. Their first claim waits until morning.
A routine Run that parks waiting for its Asks releases its admission. Settlement
or recovery can resume that checkpoint at 07:00 Pacific.

Funding resets, provider deadlines and live claims have named deadlines. A
condition only its writer can change parks until that writer acts. Member
writes retain priority, and paid grants stay with their Run.

## Rationale

The household needs Neon to suspend on an idle night and ongoing work to finish.
Pacific civil time keeps admission consistent across daylight saving transitions.
