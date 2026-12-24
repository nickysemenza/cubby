# Operator Inspector

Every record has an **Operator** section at the bottom of its detail page on
web and Apple. It shows how automation produced the record, whether that
automation is still healthy, and what to do when it is not.

The section starts folded while the record's pipeline is healthy. It opens on
its own when the server reports `warning`, `error` or `stalled`. The folded
line shows a health pill, a one-line summary, the real duration of the latest
Run, and links to that Run, its Sentry event and the Worker logs. **Copy
diagnostics** puts the summary and every block on the clipboard as text, ready
for an issue or an agent prompt.

## One slot per entity

The section reads the `<entity>.operator` report slot. The slot list is
generated from `ENTITY_KEYS` in `packages/schemas/src/entity-report-slots.ts`,
so every entity has one and a new entity gets one automatically. The report
carries the usual blocks plus an `operator` summary:

| Field           | Meaning                                                   |
| --------------- | --------------------------------------------------------- |
| `health`        | `ok`, `warning`, `error` or `stalled`; the worst one wins |
| `summary`       | One sentence the folded line shows                        |
| `runId`         | The Run behind the latest write, when there is one        |
| `durationMs`    | That Run's real wall time                                 |
| `sentryUrl`     | The saved Sentry event of a failed Run                    |
| `cloudflareUrl` | Worker observability for a failed Run                     |

## Baseline

`apps/web/src/server/generic/entity-report/repo/operator-baseline.ts` builds
these blocks for every record:

- **Waiting on you**: open Needs-you questions about the record.
- **Data quality**: gaps and exceptions from the record's data-quality score.
- **Origin**: the steps that brought in or changed the record (up to 40,
  built by `record-trace-hops.ts` and `record-trace-hop-reads.ts`). When a step
  carries an **Inferred** badge, Cubby worked out its link from time order
  rather than a stored ID reference. Steps the viewer may not see are left
  out, and no value is credited to an older step past one of them.
- **Runs**: the Runs whose writes touched the record, with timings, status
  and Sentry links for failures.
- **Provenance**: how many recorded changes came from members, Runs and
  decisions. **By Cubby** (`automaticAuditRowSql`) counts audit rows with
  provenance or a non-`member_session` Run, so it excludes a member's own edits.
- **Identity and convergence**: external IDs, with their source links, and
  the codes merged into this record.
- **Change history**: the latest audit rows, folded.

See [Evidence routes and sources](import-journey.md#evidence-routes-and-sources)
for what each route value means and how to add a new source or route.

Health comes from the Runs. A failure in the last 14 days is `error`. A
running Run whose heartbeat has been quiet for 30 minutes is `stalled`. A
paused Run, or one that needs review, is `warning`.

## Deep inspectors

Set `extensions.ports.reports` to `true` in the entity declaration. Export
`reportBindings` with an `<entity>.operator` entry from the domain's
`server/repo/report-bindings.ts`. The generator loads it alongside the repository.
`reportFor` runs the domain's inspector and the
baseline together. The domain's blocks come first, and the summary takes the
worse of the two health values. There is no central list of inspectors; each
domain owns its own.

| Entity                    | What it traces                                                                                     | Commands                                                                  |
| ------------------------- | -------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| `email`                   | Fetched → signals and unwrapped links → classified → fast path or import → settled; refusal reason | Reprocess email, Reclassify, Fetch tracking links, Dismiss non-actionable |
| `shipment`                | Delivery state, tracking sources, carrier recognition, tracking pages, items in the box, texts     | Fetch tracking links now                                                  |
| `shopOrder`               | Raw against derived delivery status, sync Runs, rate-limit gates, parcels                          | Sync Shop now                                                             |
| `purchase`                | Money conservation (stated total, expenses, settlements), sources by authority, delivery           |                                                                           |
| `financialTransaction`    | Provider claims, account mapping, transfer pair, allocations, settlement candidates                |                                                                           |
| `sourceTransactionRecord` | Provider claim, identity, accepted transaction, records with the same provider identity            |                                                                           |
| `product`                 | Food identity, image integrity, GTIN cover lookup                                                  | Verify images                                                             |
| `image`                   | R2 integrity, decode, metadata, photo embedding, processing jobs and events, attachments           | Retry failed processing                                                   |
| `recipe`                  | Import source, ingredient-line parse trace, how fresh the nutrition totals are                     |                                                                           |
| `vendor`                  | Order senders with classification hits and misses, browser domains, website and logo               | Fetch or refresh logo                                                     |
| `meal`                    | The forwarded receipt text (message intake) that logged it                                         |                                                                           |

Shipments, Purchases and Meals a forwarded text wrote also show a **Message
intake** block: each `MessageIntakeReceipt` naming the record, its parser and
any error (`message-intake/repo/operator-provenance.ts`).

Commands run existing operations. An operation needs `command` metadata in its
contract before a report can offer it.

## Privacy

The Email inspector shows its pipeline only to the member who owns the
mailbox; anyone else sees a note instead. Other inspectors never show an
Email's subject or body. The Vendor inspector counts mail per sender address
only.

`apps/web/src/server/generic/entity-report/repo/operator-slots.unit.test.ts`
checks that every entity resolves its operator slot and that each deep
inspector is bound in its own domain.
