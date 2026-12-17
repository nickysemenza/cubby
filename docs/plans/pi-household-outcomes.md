# Pi completes household outcomes

Design target. This plan grants no new permissions. Follow [session authority](../guide/work-queue.md#session-authority), [direct domain reconciliation](../adr/0036-direct-domain-reconciliation-and-machinery-retirement.md) and [accepted history](../adr/0032-accepted-history-stands.md).

## What a member should experience

A receipt arrives while the laptop is asleep. Cubby records the supported purchase, links its products, checks the related mail, Shop and payment evidence and shows what remains open. When an authorized browser returns, it reads just the missing details. A second receipt, a second computer and an MCP request can join the same investigation. A later partial refund reopens the affected allocation and net spend. The member can ask “What arrived, what is still missing, and did we get our refund?” from any of those entry points.

The answer includes separate evidence for the order, each line, each parcel and each payment. If two lines could explain a refund, show the two alternatives once, the effect of each and a way to correct the answer. Continue everything else.

**Release test.** Start from any one of those signals in a disposable household, then deliver the others in different orders, including duplicates and a correction during a browser read. Require the same authorized facts, original receipts, final balances and open questions. Run again with a disconnected browser and an unrelated member’s matching order number. Repeat on eligible live cases within standing authority. A completed Run alone earns no credit.

**Ship the journey together.** Keep browser scheduling, MCP evidence, domain decisions, Work, client updates and their replay tests on one integration branch. Use local commits as checkpoints. A green component test proves that component only. Split a release when a migration, permission change or rollback genuinely needs independent deployment. Record the reason and the compatibility test in the scorecard.

## Change the unit of work

Today a model can load a large context, choose one URL, wait, read the page, check one photo and repeat. Mail, public research and browser repair each decide which work to request. A faster page visit still leaves one round trip per decision.

```mermaid
flowchart TD
  Input["Mail · Shop · bank · Capture · Work · MCP"] --> Domain["Owning domain reads the current facts and gaps"]
  Domain -->|Already resolved| Receipt["Read back the result and cite the source"]
  Domain -->|Direct rule| Commit["Typed operation checks grants and current revisions"]
  Domain -->|Evidence or judgment needed| Pi["Join or resume a scoped Run"]
  Pi --> Plan["Pi selects independent questions and a stopping condition"]
  Plan --> Local["Cubby graph and original evidence"]
  Plan --> Remote["Authorized providers and documents"]
  Plan --> Device["Browser or photo observation"]
  Device -->|Offline or challenge| Park["Persist the exact wait and next trigger"]
  Remote -->|Rate or funding limit| Park
  Park -->|Evidence, reconnect or due time| Domain
  Local & Remote & Device --> Facts["Compare cited observations with current facts"]
  Facts -->|New evidence needed| Pi
  Facts -->|One proven answer| Commit
  Facts -->|Material conflict| Review["One decision in Work with alternatives"]
  Review -->|Answer or new evidence| Domain
  Commit -->|Stale revision| Domain
  Commit -->|Committed or acknowledgement lost| Receipt
  Receipt -->|Residual gap| Domain
  Receipt -->|Verified| Done["Update Work, Run history and field provenance"]
```

Every loop must consume a new evidence revision, a recorded due trigger or an explicit refresh. Otherwise park with a reason. Independent branches can finish while another waits. The diagram describes control flow inside existing domain operations, Runs and post-commit dispatch. Do not add a generic workflow database, another scheduler or a second copy of Work.

## What Pi needs

Give a model one compact description of the requested result, available evidence, open questions, allowed operations and remaining budget. Offer the following capabilities through the existing Cubby MCP catalog. These are responsibilities, not a proposal to add a tool for every row.

| Capability                  | Contract and owner                                                                                                                                                                                                   | Retire after parity                                                                             |
| --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| Inspect the outcome         | Extend the saved repair context and entity graph with scoped edges, fact revisions, gaps, conflicts, waits, prior decisions, authority and continuations. Return a summary and stable references first.              | Repeated schema discovery and client-specific context assembly                                  |
| Gather independent evidence | A single Pi turn requests a bounded set of typed reads. The host validates each, shares in-flight work and returns compact findings with citations. Route mail, Shop, bank and files to existing authorized sources. | Sequential model calls whose only job is to pass an identifier                                  |
| Observe a page or file      | Browsers supply structure, visible text, exact links, document and account identity, sections and images. Pi chooses what to inspect next. A public lookup receives only permitted public facts.                     | Retailer and carrier selectors, URL construction, phrase classifiers and hardcoded site prompts |
| Compare and explain         | Code Mode joins local data, normalizes units and compares candidate claims. Use model extraction for unfamiliar text, tables and images. Keep competing claims and uncertainty visible to the owning policy.         | Client-side matching, duplicated extraction and silent fallback guesses                         |
| Preview and apply           | Return a typed change set with expected versions, evidence, policy result, affected dependencies and inverse. Dispatch through existing domain operations. Return the stored receipt on replay.                      | Pi-only writers and duplicate merge logic                                                       |
| Verify and correct          | Read the resulting domain facts independently. Explain each changed field and the consequences. Undo only dependencies still owned by that revision.                                                                 | Success inferred from a tool response, audit scan or closed Run                                 |
| Resume                      | Recompute remaining needs from current facts after a signal. Keep the continuation, original checksums, unfinished child keys and next eligible time.                                                                | Polling unchanged sources, duplicate work lists and automatic whole-Run restarts                |

Use one implementation of every operation. The Cloudflare portal and direct members use the MCP transport. In-process Pi invokes the same registered handlers with a scoped principal. Web and native clients use the same typed operations. An extension executes a leased observation and returns evidence. It cannot promote its own observation into permission. Never let tool discovery, a URL or a model response enlarge the grant.

### Concurrency and recovery

- Keep a single coordinator for decisions. In Pi Durable, start independent nested tools with stable keys and `wait: false`. Park the parent until a child settles, collect its result by key and release unused work when the outcome changes. Use the existing task journal. Preserve the sequential boundary for terminal control, review, money and mutation calls.
- Start with at most three independent local reads, two background browser visits across distinct authorized profiles or origins and one reserved interactive slot. One active navigation per profile and origin. Reuse the same tab for dependent steps and respect member takeover. Treat limits as experiments under the existing tighter provider, lease and Run budgets.
- Keep short local Code Mode scripts separate from long external waits. A script may request only admitted actions. The durable host owns network calls, leases, secrets and retries. Recheck the combined bytes, calls, wall time and funding before dispatch. Include failed and nested calls in the budget.
- A notification means work may be available. Deliver it after commit only to eligible profiles. Claim through the existing authenticated command path. An unbound job binds to the first eligible claimant. Private account work requires the right verified account. Losing a signal costs latency only. Reconnect, catch-up and alarms recover it.
- Share an observation only when the member, purpose, source account, target, evidence revision, freshness and grant permit it. Verify every original independently. A changed source invalidates dependents only. A stale callback cannot settle a replacement. Preserve deliberate edits and explicit no-link decisions.
- Route simple exact matches through domain code without inference. Use one extraction for all requested fields on a document. Escalate only unresolved interpretation to a stronger funded model. Compare model routes on the same blinded cases. A missing credit balance is unknown. Exhaustion parks the affected work with a reset trigger.

### Data and proof

The domain owns each fact and its applicability. A repository loads a scoped snapshot. A pure policy makes a decision. An operation rechecks authority, locks in stable order and commits the decision, audit entry, inverse and durable follow-up together. Do not move financial rules into a prompt or SQL query.

For example, if two mugs ship separately and one is refunded, identify each parcel’s exact contents and each charge’s allocations. Preserve the original order, refund and corrected invoice separately. An order total cannot prove a particular charge, parcel or variant. Check quantity, currency, spend and posting conservation before closing. A refund request can wait for a posting while the delivered items stay verified.

Carry an opaque reference through each operation and child call. Link the initiating member, client, session reference, executing agent or reconciler, Run, source revisions, before and after values, policy and dependent changes. Resolve the current source of a field directly. Keep the audit history for past versions. Never store a cookie as provenance. Reuse existing field decisions and Run receipts before adding storage.

Work derives from the same scoped assessments at admission, filtering, counting and display. Include every applicable score below full quality and missing expected events. Group by the household result. Distinguish found, proven absent, exempt, unresolved, waiting and conflict. An unavailable source never proves absence. Reopen on contradiction. Reconcile now uses the same path with additive Fill gaps by default or explicit Refresh all. Show scale, date bounds, skips, progress and a single preview for exceptional effects.

Nutrition follows the same model. Rank recent meals, then stocked and recurring foods. Keep inactive work optional. Gather exact variant, ingredients, package size, serving weight and nutrients from authorized listings or label photos. Preserve verified labels and known values. Show meal impact and ask once per ingredient when competing in-use matches require a photo. Keep corrections under review.

## Deliver in complete journeys

1. **One order from any source.** Extend the existing repair context, Run catalog and Pi coordinator. Return useful saved facts immediately. Gather independent evidence in one turn, with scoped claims and continuation after interruption. Instrument wall time, pickup, browser execution, model work and verification. Prove the same outcome from mail, Shop, Work, Capture and member MCP.
2. **One decision and correction path.** Route typed proposals through the owning policies. Test a split shipment, a contested payment, a cancellation, a late refund and a correction after a member edit. Require provenance, audit, inverse, post-commit readback and proactive drift detection. Preserve the frozen ledger and explain every delta.
3. **Reuse beyond orders and remove duplication.** Prove the same capabilities for a food label, a manual and a missing recurring event. Verify Work counts, absence and resumable account reconciliation on each client. Replace old site paths after equivalent live coverage on familiar and unseen layouts. Delete stale clients, docs, flags, tests that only assert removed shims and redundant adapters together.

Ship each complete behavior with its call sites and deletion list. Separate a migration or deployment only when independent rollback or attribution needs it. Test repeat delivery, browser handoff, revocation, crash after commit, provider failure, counter-evidence and a second run that performs no duplicate external reads or writes.

## Score the result

Use the [Pi acceptance scorecard](../guide/pi-acceptance.md) for the targets, comparison protocol, journey checks and evidence history. Update it when a change affects a gate.
