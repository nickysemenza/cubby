# ADR 0043: Authored wardrobe records

Status: Accepted.

## Decision

Store a member's current fit judgment in `ProductFit`, keyed by member and
exact Product variant. Keep the product's cut and labeled size on Product.
Separate altered garments and negative judgments from confirmed fits when
comparing sizes. Ownership alone conveys no fit judgment.

Store a logged use in `ProductUse`, keyed by member, exact Product variant and
the client-supplied local calendar date. A batch records only new days. An
idempotent retry returns the original batch receipt, and undo retires only its
new rows. A new action ID can record the day again after undo. Ownership
insights count stock while wear insights count logged days. Rankings and
stock quantities continue to use their existing inputs.

A saved look is an `InventorySet` whose chosen variants are
`inventorySetProduct` links. This extends [ADR 0022](0022-named-groupings-are-saved-views.md)
for an explicit authored selection and follows [ADR 0007](0007-generic-entity-links-and-external-ids.md)
for membership. The links carry no quantities or per-copy identity. Current
availability follows the author's owned stock. Moving stock can make a piece
unavailable. Identical replacement stock can make it available again.

Record the author login alongside the member attribution. The household can
read the records. The original login must still represent the recorded
member to edit or undo. Generic entity and media writes cannot mutate a
look. Product and member merges hold when a donor has live wardrobe history
until there is an inverse that can restore the complete merge and the original
authors. Product deletion retains live wardrobe references.

## Styling and photos

Show the candidate descriptions to the current member before sending the
request and optional inspiration image to the configured provider. The
provider receives temporary references. Cubby validates those references
against the consented candidates and rechecks stock when suggestions return.
Prompts and analysis images stay out of application caches and operation
receipts.

A member may separately share an inspiration photo with a look. The dedicated
save verifies a staged upload belonging to the signed-in author, copies it
to a server-controlled key and adopts it in the same transaction as the
look. Saving with no share choice leaves an already shared photo in place.
The author can turn sharing off in an edit.

## Rollback

Disable the Wardrobe write entry points first and retain compatible readers,
the three tables, and their audit records. Existing inventory, stock
ownership and Product ranking workflows have no dependency on new writes.
