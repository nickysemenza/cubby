# Architecture decision records

Each ADR records one durable decision and its reasoning, and stays after the
decision ships. Once a superseded ADR's successor or owning doc carries
everything still in force, shrink it to a stub: title, status naming its
successor, acceptance date, a one-paragraph decision and a pointer to git
history for the full text. Name a new ADR `NNNN-kebab-title.md` with the next unused
number, head it `# ADR NNNN: Title`, and add a `Status:` line plus a row here.
Supersede an accepted decision with a new ADR rather than rewriting it; edit
live contract details in place.

| ADR                                                                   | Decision                                                                           |
| --------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| [0001](0001-entity-relationship-authority.md)                         | Entity relationship authority                                                      |
| [0002](0002-meal-recipe-preparations.md)                              | Use Meal Recipe occurrences as preparations                                        |
| [0003](0003-meal-nutrition-entries.md)                                | Derive meal intake status from its date                                            |
| [0004](0004-plant-cultivar-grain.md)                                  | Plant as the cultivar grain between Ingredient and Planting                        |
| [0005](0005-image-capture-provenance-from-sightings.md)               | Image capture provenance derived from sightings, not stored per device             |
| [0006](0006-durable-entity-identity-and-attachments.md)               | Durable entity identity and one attachment table                                   |
| [0007](0007-generic-entity-links-and-external-ids.md)                 | One entity link table and one external identifier table                            |
| [0008](0008-usda-release-durable-object.md)                           | Serve each USDA release from a SQLite Durable Object                               |
| [0009](0009-content-hash-merge-gate.md)                               | Gate merges on content-hashed check results                                        |
| [0010](0010-mail-import-unattended-burn-down-interactive.md)          | Unattended Mail import, interactive Burn-down (executor policy superseded by 0031) |
| [0011](0011-email-as-a-first-class-entity.md)                         | Email as a first-class entity                                                      |
| [0012](0012-import-convergence-through-burn-down.md)                  | Import convergence through Burn-down                                               |
| [0013](0013-stock-tracking-inherits-from-product-category.md)         | Stock tracking inherits from Product Category                                      |
| [0014](0014-path-routed-ci-lanes.md)                                  | Start only the CI lanes whose inputs changed (superseded by 0020)                  |
| [0015](0015-unified-durable-work-coordination.md)                     | Shared durable execution for member-requested AI work (superseded by 0025)         |
| [0016](0016-shared-assessments-and-feedback.md)                       | Shared Assessments and Feedback (superseded by 0025)                               |
| [0017](0017-subscription-funded-model-fallback.md)                    | Subscription-funded model fallback (superseded by 0027)                            |
| [0018](0018-current-member-filter-token.md)                           | `@me` is a declared value of Ledger Party filters                                  |
| [0019](0019-domain-first-server-layout.md)                            | Domain-first server layout                                                         |
| [0020](0020-cache-routed-ci.md)                                       | Start every Linux lane and let the cache route                                     |
| [0021](0021-derived-values.md)                                        | Derived values: one declaration, one cache, one drain (engine superseded by 0025)  |
| [0022](0022-named-groupings-are-saved-views.md)                       | Named groupings use saved views and Locations                                      |
| [0023](0023-lists-are-declared-over-a-relation.md)                    | Lists are declared over a relation                                                 |
| [0024](0024-repository-read-declaration.md)                           | Every entity reads through one declared scaffold port                              |
| [0025](0025-radical-simplification-of-background-work.md)             | Shrink Cubby's machinery in place on Workers and Neon (partly superseded by 0034)  |
| [0026](0026-source-occurrence-and-accepted-evidence.md)               | Source occurrence owns accepted bank evidence                                      |
| [0027](0027-tier-routed-models-on-a-funding-first-ladder.md)          | Tier-routed models on a funding-first ladder (superseded by 0045)                  |
| [0028](0028-cubby-acts-first.md)                                      | Cubby acts first; members correct                                                  |
| [0029](0029-evidence-facts-and-reconcilers.md)                        | Records are reconciled from evidence, answers and decisions                        |
| [0030](0030-bounded-windows-for-routine-background-work.md)           | Bounded windows for routine background work                                        |
| [0031](0031-member-sessions-answer-record-gaps.md)                    | Member sessions answer record gaps                                                 |
| [0032](0032-accepted-history-stands.md)                               | Accepted history stands                                                            |
| [0033](0033-multi-source-orders-and-shop-mcp.md)                      | Multi-source order convergence and Shop MCP                                        |
| [0034](0034-durable-object-run-actors-and-provider-gates.md)          | Run actors, provider gates and household machinery on Durable Objects              |
| [0035](0035-cooked-vs-raw-nutrition-and-yield-transforms.md)          | Cooked-vs-raw nutrition, yield transforms, and costing guardrails                  |
| [0036](0036-direct-domain-reconciliation-and-machinery-retirement.md) | Direct domain reconciliation and machinery retirement                              |
| [0037](0037-vite-task.md)                                             | Share CI results and Worker builds through Vite Task                               |
| [0038](0038-outings-artists-places-and-rankings.md)                   | Outings, Artists, Places, and pairwise rankings                                    |
| [0039](0039-tiered-entity-quality-scoring.md)                         | Tiered record quality scoring with unpadded defect gates                           |
| [0040](0040-where-shared-rules-live.md)                               | Where shared rules live: server, generated Swift or Rust                           |
| [0041](0041-questions-outlive-their-run.md)                           | A question outlives the Run that asked it                                          |
| [0042](0042-pi-works-the-members-browser.md)                          | Pi works the member's browser through thin glue                                    |
| [0043](0043-authored-wardrobe-records.md)                             | Wardrobe fit, wear and authored variant sets                                       |
| [0044](0044-one-permission-set-per-member.md)                         | One permission set per member, in the app or through an agent                      |
| [0045](0045-included-only-funding-and-unified-decision-ladders.md)    | Included-only chat funding and unified decision ladders                            |
| [0046](0046-unified-database-session.md)                              | Unified database session and single interactive Hyperdrive pool                    |
| [0047](0047-single-worker-and-lazy-entity-runtime.md)                 | Single Worker with structural lazy entity and table seams                          |
| [0048](0048-health-archive-and-evidence-retention.md)                 | Private R2 health archive and evidence-preserving retention                        |
| [0049](0049-catalog-replication-and-local-index.md)                   | Durable catalog replication for on-device search                                   |
| [0050](0050-deepening-entity-presentation-and-server-seams.md)        | Deepening entity presentation, manifest primitives, and server seams               |
