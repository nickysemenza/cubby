# Duplicate bookkeeping

Apply a source-proved duplicate through its owning merge under
[session authority](../../../../docs/guide/work-queue.md#session-authority).
Read both originals, expenses, claims, allocations and merge impact. Identify
the survivor and preserve both evidence trails. Research ambiguous candidates
and route unresolved facts through [open work](../../../../docs/guide/work-queue.md#open-work).

## Purchases

Merge with `entity.merge purchase` when original evidence identifies the same
vendor, account and exact order or transaction, the survivor is unambiguous,
and every expense and payment leg is accounted for. Contractor progress payments
and other deliberately separate transactions remain separate Purchases even
when they share an order or project. Distinct shipments, refunds and adjustments
may belong to one Purchase while representing different money: preserve those
legs. A direct merge moves all lines and allocations on Purchases without
order ids. Same-Vendor Purchases with the same normalized order id use the
mail-admission booking and settlement rules.
Honor cross-Vendor and conflicting order-id refusals. Order ids compare
normalized (label, case and leading `#` removed), so `Trip ID: X` and `x` are
one identity, and the survivor keeps the id without its label.

For duplicates across Vendors, first establish the Vendor identity. Preview
the Vendor merge in `entity_read.preview` with the merge command as
`operation`. Review every Purchase fold, the reported blockers, and the
predicted Vendor spend before committing. A pair of compatible accepted
imports converges inside the Vendor merge. Check the predicted source and
line moves. A source-claimed statement lump or a legacy receipt link that
would retire needs reviewed, claim-preserving reconciliation.

When two accepted source documents imported one order twice (a pre-payment
notice and its receipt, both itemizing the same lines), read both originals,
then call the Purchase merge with `sourceOrder: true`, the receipt's Purchase as
`keepId` and one duplicate in `mergeIds`. In one transaction it moves the duplicate's accepted
source orders onto the survivor, binds each duplicate line to a survivor line of
the same amount (the best valid one-to-one assignment within each amount,
preferring the most booking-fact matches, then title, then role matches; a tie between two
assignments refuses; the survivor keeps its own description) and retires it, then folds the
rest through the Purchase merge. A booking code, spending category or trade
only the duplicate line holds moves onto its survivor line. It refuses
different Vendors, vendor accounts or order ids; Purchases without the same order id whose
source Emails share no thread and date; lines with no survivor line of the same amount; a line whose Product,
Project, quantity, party attribution, booking code, category or trade
conflicts with the survivor's, a category the survivor's non-principal line cannot hold, or a booking another survivor line already holds; financially claimed lines; and a duplicate with
no accepted source. Those stay review work. `already_applied` means this
command already retired the duplicate's lines; a duplicate a plain merge
folded in is refused for review. Replaying the duplicate's Email reaches the
survivor without new spending.

When original documents prove one purchase across different numbers or
threads, obtain member review of the evidence and line pairs. Use
`sourceOrder: true` with `reviewedDocuments`. Include both current order ids,
the duplicate Email id and checksum, the reason, and each duplicate Expense
id and signed cents paired with its survivor id and cents. Keep the paid
invoice. The duplicate must have no settlement. Changed item prices, tax
or shipping require a fully paid survivor. Only unmatched productless zero
lines may remain on the survivor. Resolve Product conflicts first. Never
clear identifiers to get around a refusal.

## Expenses

For an explicitly instructed deletion under [session authority](../../../../docs/guide/work-queue.md#session-authority),
`entity.delete` on Expense is limited to redundant lines with no ledger claims or
source-owned references requiring transfer. Read the full record and incoming
delete connections first, and establish from original evidence that the same
money is fully represented by the survivor's line or itemized lines. A legacy lump and
an imported itemization qualify only when their common source is established,
the full signed sum agrees, and attribution is settled. Preserve project,
party cents, source evidence and any real payment or quantity history through
the supported writers before retiring the duplicate.

For a claimed or otherwise source-owned Expense, use an atomic reviewed
reconciliation or transfer that preserves the claim and survivor linkage in
the same transaction. `entity.delete expense` retires its ledger source claims;
deleting first and reattaching later leaves an interruption window. If no
supported writer can preserve the required evidence atomically, record the
duplicate and the missing operation.

Afterward, read back every affected record. Verify the intended duplicate is
retired or redirects to its survivor, retained sources and links survive,
`SUM(Expense.cost)` changes only by the proven redundant booking, payment
allocations still match real transactions, and stock has not been received or
removed. Report the removed duplicates and remaining unknowns.

Product duplicates use the shared
[exact-variant identity rule](../../product-enrichment/references/product-identity.md).
Other entity kinds require their own supported merge contract and proof of the
same underlying identity; this rule does not authorize merging accounts,
owners or transactions merely because their names or amounts match.
