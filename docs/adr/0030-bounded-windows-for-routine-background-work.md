# ADR 0030 · Quiet hours for automatic work

## Decision

Cubby defers new automatic work between 23:00 and 07:00 in America/Los_Angeles.
The Worker and Apple background task check the household wall clock before connecting. Routine work alone must not wake the database overnight. A Pi cohort finishes its active provider turn and parks before the next send.
A daytime check at 07:00 or 19:00 Pacific admits mail planning and catches up missed work.
The morning check also admits daily upkeep. An explicit drain from a
member or a Member session uses the same admission and can check mail at
any hour. Its claim carries first-start permission through runnable slices
while runnable work or a short, named wait remains. The broad mailbox crawl
uses its own member-started Pass and yields between provider pages. A drain can
advance a due crawl page, and the Pass's own wake admits later pages. A drain preserves mailbox switches, individual
backoff, member stops and paid approvals.

Member requests run at any hour. The first claim records admission. Its pages, retries,
directly dirtied scopes and required Asks can finish overnight. A member import keeps
its admission through discovery, booking and finalization. Snapshot rebuilds, deriving
Needs you items, import-completion Sweeps, new history selections and mailbox
censuses are independent starts. Their first claim waits until morning.
A routine Run that parks waiting for its Asks releases its admission. Settlement
or recovery can resume that checkpoint at 07:00 Pacific.

Idle nights need no database wake. Funding resets, provider deadlines and live claims
have explicit deadlines. A condition only its writer can change parks until that writer
acts. External configuration also gets a daytime check. Queue recovery and empty
deliveries each have four retries. Background deliveries share six invocation slots
and queue for household writes. Member writes retain priority and paid grants stay
with the Run that received them.

## Rationale

The household needs Neon to suspend on an idle night and ongoing work to finish.
Pacific civil time keeps admission consistent across daylight saving transitions.
