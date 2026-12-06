# ADR 0029: Records are reconciled from evidence, answers and decisions

Status: Accepted. [Work queue flows](../guide/work-queue.md#scopes-asks-run-actors-and-scheduled-passes) own execution and open work.

## Decision

An observation records what a source said. An Answer records what a named
Producer concluded from exact inputs. A Decision records an actor's choice.
Keep these inputs and their provenance independently of the records Cubby
derives from them. A correction appends evidence. Releasing an assignment
hands that field back to Cubby; an independent veto survives the release.
A model result cannot acquire the authority of a member decision on replay.

### Reconciler ownership

One reconciler owns the columns it publishes for a scope. Imports, commands
and MCP tools supply evidence and decisions through the same boundary.
Authored records keep their ordinary writer. A reconciler can propose creating
a catalog record through its declared creation policy; it cannot acquire the
right to revise the member's catalog values. A money scope reads committed
history through declared keys and publishes its own economic event. Order
itemization and bank settlement share evidence without becoming two writers
of spending. [Evidence convergence](../guide/import-journey.md#converge-on-the-financial-event) owns
the matching, accounting and correspondence rules.

Ownership is enforceable. The registry checks read/write relationships and
the traced repository checks the actual table, columns and transaction.
Bounded reads cover absent candidates as well as positive matches. A catalog
inference may read committed money history without imposing a circular
derivation order. Ordinary current-value dependencies must remain acyclic.
The entity contract owns declarations
and publication; the [kernel declarations](../../apps/web/src/server/kernel/define.ts)
own the executable interface.

### Invalidation and publication

A writer discovers scopes from changed facts and invalidates existing consumers
through their recorded keys in the same transaction. An initial empty search
for an order must wake when its first candidate appears. A lookup registers
both its key and the revision it read. If a writer changed that revision
before registration, the consumer owes another visit. A scope replaces its
dependencies as it computes; discarded inputs cease to wake it. Reordering
work can improve throughput but cannot determine the result. Repeated changes
to one pending scope coalesce without pushing an already-due visit into the
future.

A worker claims a scope, loads its inputs, computes its desired records and
compares them with the live bindings. It can do expensive reads and computation
outside the write transaction. Publication takes the household write gate and
checks the claim, input revisions and scope sequence. A changed input or expired
claim discards the speculative result. Commit records the resulting values,
bindings, decisions, work and downstream invalidations together. A failure
cannot publish money without publishing the evidence that accounts for it.

The write gate is split by lane into three independent transaction-scoped
advisory locks so background mail and catalog work never queue interactive
money writes or ordinary non-money entity CRUD:

- **`money`** (`cubby:household-write`): covers money-lane reconciler applies,
  financial reconciliation, settlement allocations, spending mutations, and
  transactions that read a proposed destructive or financial effect before
  accepting it. A second money writer must not slip between that read and
  acceptance.
- **`mail`** (`cubby:mail-write`): covers mail evidence publication, Gmail
  discovery batch ingestion, and `emailState` reconciler applies. Mail
  publication leaves `emailState` dirty for batched asynchronous reconciliation
  instead of running synchronous per-message reconciles under any gate.
- **`catalog`** (`cubby:catalog-write`): covers `fields` reconciler applies and
  catalog-lane derived writes.

Ordinary non-money entity CRUD (Products, Recipes, Tasks, Locations, Inventory,
Garden records, Projects, etc.) runs in plain read-committed transactions
without taking a write gate; only when a write dirties a watched kernel key
does `markDirty` admit the affected lane's gate (or reuse whichever lane gate
the transaction already holds, preventing cross-lane blocking and lock-order
inversion).

Within each lane, only member writers queue, for up to 10 seconds within a
20-second transaction budget. Background writers probe and yield to queued
members. A failed probe rolls back a background transaction holding locks.
Finish external awaits before taking any gate.

Owned-column SQL enforcement (`owned-columns.ts`) is enforced in integration
tests via the traced test pool rather than lexing every production Worker
statement at runtime.

### Durable work

A dirty scope owes a derivation. An Ask owes one Answer for an exact input.
A Pass owes the next page of a resumable operation. These forms share one
claim protocol, with a deadline, fenced publication and an explicit next
eligibility or dependency. Runs attribute work and retain outcomes; starting a
Run does not create another execution queue. Durable Object state accelerates
execution. PostgreSQL holds the authoritative work and answers required for
recovery. [Scopes, Asks and Passes](../guide/work-queue.md#scopes-asks-run-actors-and-scheduled-passes) owns retries, unknown
sends, cost, settlement wakes and quiet-hour admission.

`Ask` is a work queue, not history. An `Answer` carries its request identity
(SHA-256 of canonical `[feature, input]`) and the envelope's output revision,
so scope history reuses a retained Answer without its Ask. Retention prunes an
answered Ask once no scope with an open gap links or used it, no linked scope
has yet to reconcile past the Answer and no live Run waits on it. A feature
whose history readers still need the Ask input keeps it.

### Identity, merge and delete

Retain stable record keys separately from mutable content. An external
identifier, correction or new match must not silently replace an existing
record's shortcode. A merge resolves references to the survivor while keeping
the absorbed record's evidence addressable. The entity's merge policy owns
reference transfer, conflicting decisions and conservation checks. Record a
distinct decision when the evidence rules out a candidate; future matching
must honor it. A rejection uses the existing transactional deletion policy,
including dependent-record checks. A later observation cannot recreate a
record over a member's standing decision.

### Hands-off resolution

Expose the reason for the record's current stage, the evidence or Ask on
which it depends, the responsible actor and the actions the writer will accept.
Read these from the same scope state used for execution. A view does not start
a reconciliation. A domain owner can settle a proved outcome through its normal
writer. The [Work guide](../guide/work-queue.md) owns the visible queues,
choices and waits. The [glossary](../../GLOSSARY.md) defines the actors and
standing facts.

### Changes that would rewrite history

[Accepted history stands](0032-accepted-history-stands.md). Reuse a compatible
retained Answer under its original provenance. A selected reconciliation
Sweep stores up to 50 record codes at start; its first step resolves scopes
and its subsequent pages use ordinary publication. A material change to
protected values, ownership or bindings needs the precise proposed difference
and the owning proof. Preview includes expected Ask cost. Approval recomputes
under the gate. A changed effect refreshes or retires the proposal. A matching
effect and its receipt commit together after the shared publication read-back.
A group preview selects by change shape and commits only its listed proposals.
Each proposal keeps its own exact input and effect checks. A fenced visit
that stamps unchanged financial evidence also retires its routine proposal.
Member Sweep proposals and deferred statement-history choices survive that
cleanup. Keep as recorded stores the member’s approval receipt and the reviewed
evidence basis, then retires the proposal. Queued follow-ups retain their sequence.

## Rationale

Evidence arrives out of order. A bank posting can arrive before its order,
an order before its itemization, and a correction after a member has already
identified the record. Independent importing and matching writers can each
create the same spending. A single owning scope, stable identity, input fence
and transactional publication make replay safe while retaining what each
source actually supplied. Members can inspect or correct an outcome without
reconstructing a particular sequence of jobs.

The cost is explicit declarations, dependency keys and fenced writes. Paying
that cost once in the kernel lets domains implement proof and accounting
without inventing independent queues or lock protocols. Exact inputs bound
work to the records affected by a change. A deploy alone cannot authorize a
scan and rewrite of accepted household history.
