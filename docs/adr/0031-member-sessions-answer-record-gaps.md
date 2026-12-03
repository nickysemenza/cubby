# ADR 0031: Member sessions answer record gaps

Status: Accepted.

A member can run Claude or Codex sessions on their own subscription to work
Cubby's background work in place of the Pi and the Worker. These Member
sessions cost the household nothing, and they can research beyond what Cubby
captured: read related records, browse, and inspect retained media. The Pi can claim routine work without a Member session.

A Member session pulls its work over MCP from records with gaps, the same way
`product-enrichment` works the Research queue. It records each result as a
Cubby suggestion with its sources, under the same auto-apply policy as the
Worker's suggestions. It never counts as a member decision. Research adds
evidence, and Cubby derives the field's question again from that evidence. The
suggestion settles the gap, and any queued Ask for that gap is retired. Answers
need not match the Worker's prompt: better answers come before comparability.

An explicitly started session records selected record assignments on its Run,
with a renewable lease. The Pi uses the same assignments for a routine Run of up to five records with one cause. Queue eligibility is read before taking the household write gate. Claim publication rechecks that the records are live and unleased. Session completion fences the live assignment and its outcome receipt after reading the queue. Both publication paths check for record audit writes newer than the queue read's start. A live lease excludes both another Pi Run and a Member session. The purchase coordinator's six turn slots and household funding policy apply. The Agent admission Pass retries partial work reads independently of purchase discovery. A member cancellation holds its cause and outstanding records. A same-Run outcome receipt and a complete current Work
read with no remaining Agent work are required to complete an assignment.

The Pi answers Agent work and Evidence waits only. Member holds belong to
the member. Every write uses the same catalog and owning proof as a Member
session, with a receipt under its own Run. The Pi cannot authorize new
spending beyond automatic policy, delete household data (including marking
a kept Email unrelated), or resume AI work a member stopped. A standing
purchaser choice for a group of Emails requires the member.

## Considered options

- **Sessions claim queued Asks.** Rejected. Asks with an inline producer are
  claimable by the runner, so the Worker and a session could both answer one,
  and an expired external claim turns the Ask unknown instead of returning it to
  the Worker. A researched answer stored under the original prompt's identity
  would be replayed as that prompt's answer.
- **Tunnel the Worker's model calls to a local proxy on the subscription.**
  Rejected. Backend API traffic served by a consumer subscription is likely
  outside its terms, and Cubby would stall whenever the member's computer slept.
- **No lane; existing tools plus one-off repairs.** Rejected. Model spend was
  only a few dollars a day, so cost alone did not justify a lane. Researched
  answers at no cost did.

## Consequences

Decision-tier choice Asks (Jev and Clef) stay on Workers AI, since their
calibrated probabilities are the answer. A Member session may book a uniquely supported
outcome under the household's standing booking authority. It preserves explicit
member decisions and asks for private intent when evidence cannot determine an
allocation. It partitions writes by the affected order or settlement, including
all related Emails. A stable operation id and a receipt identify each commit
across retries.
