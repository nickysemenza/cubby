# Entity connections

Connections shows the record's actual relationships, their evidence paths and
scoped Suggestions. The graph and related-records tables share the same
declared relationships. A graph path explains a connection without authorizing
a write.

## Email and Purchase links

The Email owner evaluates each retained order event against its original and
evidence revision. A unique exact order match with accepted Purchase evidence,
a proven purchaser and no contradictory decision links automatically. Amount
and date can supply options for review. A member's decision applies to its
proven order group, and a dismissal suppresses the scope it names.

Use **Review and import** on the Email or **Emails** on the Purchase to inspect
the evidence and choose a link or dismissal. Work offers executable choices
for identity ambiguities. Applying a choice rechecks the event, original,
current evidence and the member's authority. Accepted import sources retain
their own evidence and correction path.

## Record proposals

Entity-pair Suggestion families (`entityPairSuggestionFamilies` in
`packages/schemas/src/suggestion.ts`; today only `product_pair`) still reach
Relations, so a record with a pending pair shows a compact "Possible match" mark
that links to its Relationships section. Member Wrong and Dismissed decisions and
suppression still exclude a pair. Pairs come from deterministic import-time
matching and the `product_enrichment` propose action.

Product identity pairs compare two live Products; a Product may have multiple possible matches, so they have no exclusive target claim or settlement eligibility. Identity conflicts and merge policy decide whether a pair can apply.
