---
name: photo-inventory-import
description: Import household belongings or wardrobe photos into Cubby from a photo_inventory Run, preserving evidence, ownership, locations, and duplicate decisions.
---

# Photo inventory import

For a durable `photo_inventory` Run continuation, load
[run-workflow.md](references/run-workflow.md). It gives the ordered MCP steps,
review stop, and run identity used by the import-run agent, Codex, and Claude.

A household member uploads photos through the Cubby iOS/macOS app (the
`PhotoImportRunUploader` path) into a `photo_inventory` `Run`
(`RUN-…`). Use the Run's capture intent and the requested apply mode.
`defaults` carries the capture intent (`receive`, `evidence`, or `historical`) and
optional storage `locationId` from the native app. A new belongings import defaults
to `receive`; uploading never receives stock. Read these shared defaults before
proposing groups, and preserve explicit per-item exceptions.
`ledgerPartyId` names the one member whose belongings the run is; a run never
mixes household members' items, so every group's owner defaults to that same
party. Free-text `notes` gives context such as a location by time window
(e.g. "9:15–9:40am: primary closet"). Work exactly one run per invocation.

## Read the run

Call `run_read.run_context { runId }` for `ledgerPartyId`, `notes`, and the
run's photos, one page at a time: pass `nextCursor` back as `cursor` until it
is null. Filter its images to `targetState: "pending"`; the pages are in
capture order (`capturedAt`, undated photos last), even across batches
appended to the same run. Each image carries `targetState`, `capturedAt` with
its `capturedAtOffsetMinutes`, `position` (picker order within one upload),
`description`, and `recognizedText` (on-device Vision OCR plus the cloud
description, when either has run). Read those summaries and capture-order
adjacency first; match `capturedAt`, read as local time through its offset,
against time windows in the run's `notes` to place each item. When the summary leaves the item, its label text, or a group boundary unclear
and you can view images, pass `withImageUrls: true` and open that photo's `viewUrl` with the
host's image viewer or an HTTP download: a JPEG bounded to 2048 px with HEIC converted and
orientation applied, large enough to read a label. `cutoutUrl` is the transparent PNG cutout and
`originalUrl` the source bytes. Most groups resolve from the summary alone. Browser screenshots
are a last fallback: they can be blank or show the previous image before decoding finishes. Read OCR
and descriptions as leads: object type, brand and country readings can contradict the photo,
and the actual label takes precedence when they conflict. Background
removal is queued for every image automatically; cutouts appear only while
image processing is enabled and a paired Apple device is connected, so a
missing cutout is not an import failure.

Put each verified barcode from the label on the group's `externalIds`
(`source: "gtin"`, `kind: "gtin_14"`), inside `product.create` or the existing
Product's `review.productChanges`. Approval adds identifiers with the photos,
so a later order line can match the Product exactly. See
[product identity](../product-enrichment/references/product-identity.md).

## Group and identify

Expect ordinary phone uploads in no particular order. Group images into one
physical item from what they show: description, OCR text and visible features,
with capture order and adjacency as hints. Front, back, then labels is a helpful
sequence, never a requirement. Every close-up of a size tag, care label, box, or
other identifying label is `purpose: "label"`, never `item`.

Attach a label to a garment only when the photos support that pairing. Hold a
label-only or ambiguous photo instead of guessing: propose it as its own group
with an `unresolvedReason`, `stockIntent: "evidence"`, no `inventory`, and no
facts copied onto another garment. Do not skip it. Lookalikes with an
unclear boundary stay separate and unresolved.

A scan has limits. A session that pages the whole Run may match a distant label
when the evidence proves it. The hosted agent can extend only the previous
page's boundary group, so hold a label it cannot place. Never report that every
late label was reconciled. Distinguish
`dupefile` (the same shot again), `additionalview` (another angle of the same
physical thing), and `physicalcopy` (a distinct owned instance) — only
`physicalcopy` changes inventory quantity; `dupefile` and `additionalview`
attach as extra `item` images on the same group, never as a second Product or
a quantity increase. Videos are unsupported: flag them as a skip; never treat
one as imported.

Name and match per [product identity](../product-enrichment/references/product-identity.md): `Brand Model — Color, Size`, one Product per exact variant. Prefetch page matches once via `product_enrichment_read.bulk_product_candidates` (deduplicating repeated titles and label IDs), then call `run_read.product_candidates` when purchase, own-photo, or inventory evidence is needed — it searches the full catalog for exact matches and tags each candidate with `proofTier` (`proven | inferred | candidate | none`) and `provenBasis`. Compare exact variant facts yourself; rank, visual similarity, and missing own photos are leads, not proof. Use `entity_read` (`action: "resolve"`, `entity: "product"`) or `search_read.similar` only for unanswered questions. A `proven` candidate or exact-variant UPC/SKU supports `existingId`; shared style/model numbers only rank candidates. Record competing variants as unresolved; create a Product when nothing fits.

For apparel, use existing types under root `Apparel` (never create a new root,
group, or type; report unlisted types as gaps):

- **Shoes** (pair = quantity 1, never 2): Sneakers, Boots, Sandals, Heels, Loafers, Dress shoes, Slippers.
- **Clothes**: Tops, Shirts, Pants, Shorts, Jackets, Skirts, Sweaters, Dresses, Vests, Activewear, Underwear, Socks, Sleepwear, Swimwear, Hoodies & sweatshirts.
- **Accessories**: Bags, Jewelry, Scarves, Sunglasses, Belts, Hats.

Populate structured fields on `product.create` (`brandId`, `model`, `color`, `size`, `sizeSystem`, `fit`, `materialComposition`, `careInstructions`) from legible tags/labels alongside verified `gtin_14` `externalIds` so zero-LLM convergence matches purchase lines in either order. Exact model, size, fabric and care need evidence in a label or a proven catalog match; leave unreadable or unsupported values empty. Appearance alone never proves them.

In `notes`, describe visible features such as pattern, neckline and sleeve length in plain words the member can edit, then transcribe legible tag text verbatim. Keep both out of the name (`Brand Model — Color, Size`, or `Gray crew-neck t-shirt — M` when the tag shows only a size). Product notes apply to every copy, so never put one copy's condition there; Inventory has no notes field. One Product per exact variant; identical copies share one Product with quantity >= 2.

## Propose the groups

Send groups with `run.propose_groups` `{ runId, groups }` — the same group
shape `run.commit_group` takes, minus `runId`, plus optional `evidence`
(why these photos are one item and why this Product). Nothing is written to
Products or Inventory yet: the user reviews and edits groups on the run page,
then approves one or a selected batch. Approval runs `run.commit_group` for
each selected group with its reviewed payload. Call
`run.commit_group` directly, or approve with `run.approve_groups`,
only when the user explicitly asks to skip or finish review. Direct Product or
Inventory writes require `review` with `observedName`, `stockIntent` and a null
`unresolvedReason`; skip-only groups complete without review. Member approval
records confirmation provenance and settles the proposal inside the same
Product/Inventory transaction, with independent outcomes for each batch group.

Each group: `product` is `{ kind: "existing", existingId }` or
`{ kind: "create", create: {...} }`; `images` (`purpose: "item" | "label"`) and
`skip` (with reason) partition every image in the run exactly once. When a
`create` group proves one live Product (and no photo-lineage veto excludes it),
the server pre-binds it to `existing`, saves the draft in
`review.observedIdentity`, sets `review.provenMatch`, and stages missing-only
`review.productChanges` (refreshing or reverting to `create` as catalog
Products change while the Run stays open); omit `provenMatch` and
`observedIdentity` (server-owned). Include `review` (`observedName`,
`unresolvedReason`, and `stockIntent`: `evidence | counted | historical | receive`).
Choosing a catalog Product preserves the observed identity; unknown brand/model
alone does not block a new item. Resolve concerns with `run.resolve_concern`
`{ runId, groupKey, reply? }`. Reject candidates with `run.reject_candidate`
`{ runId, groupKey, productId, operationId }`: photo-lineage vetoes follow
regrouping and become durable `distinct` Decisions on commit (following merged
Products) so duplicate convergence keeps them separate. Read `steps` and
`blockedReason`; inference failure is retryable and never blocks apply.

Only `receive` includes `inventory`: a whole-number quantity, real location,
and ownership. Omit both ownership fields to use the Run member, or pass
`ownershipMode: "explicit"` and `ownerPartyId` (null means household stock).
Ownership has no `person` value. Use the Run's structured default location first, then resolve per-item location
exceptions from its notes. If owned items lack a location, keep `receive`, omit
`inventory`, and leave destination selection to the shared run control on web;
do not repeat the same location question for every item or invent a holding location. Notes that say where items are stored
("stored in bedroom closet") mean the pictured items are owned and kept there:
propose `receive` into that Location for each item, not `evidence`, unless the
photos or member say it is counted, historical, or only a reference. Historical or sold items and stock
already counted attach evidence without receiving anything; historical intent
does not record a sale. If ownership is genuinely ambiguous, retain an explicit `unresolvedReason`.
Use `counted` if these photos show the
already-recorded item, and leave an explicit concern when that distinction
cannot be resolved. Stock is added only for a proposed new physical item.
When the Product is already stocked, the member says whether this item is
already counted, moved, or another copy. Add to stock only on an explicit
another copy. A move is staged for the whole existing entry and takes effect on
approval; never split it or receive the same copy again.
Never downgrade an intended receive to `evidence` because an `inventory`
payload was refused: the run page then defaults to reference-only and hides the
destination. Member ownership needs no ownership fields, so drop
`ownershipMode`/`ownerPartyId` and resend; if it still fails, keep `receive`
with the refusal as `unresolvedReason`.

Attaching to an existing Product preserves its fields, existing gallery order,
and cover. Only explicit `review.productChanges` updates the selected name,
category, Brand selection (`brandId` or proposed `brandCreate`), model, notes, or tags, atomically with attachments and
Inventory. Leave it absent unless the user chose those changes.

Use a stable `groupKey` per physical item. Read proposal `origin` before
regrouping: agents may replace or remove unreviewed proposed groups, but must
leave member-reviewed groups and their images intact. A proposal touching a
protected group or image fails with the conflicting group named; regroup only
the remaining photos. `committed`/`discarded` groups are frozen and come back
in `frozenGroupKeys`.
Read the outcome with `run_read.proposals`: a group left `proposed`
with `conflict` hit an exact case-insensitive name/alias collision (re-propose
with that `existingId` or a distinctly different name); `lastError` is a
failed approval to fix and re-propose.

Set the Product's `imageOrder` (own item cutout first, verified catalog image
second, labels last) only when a catalog image is added after the own photo
already exists — see the cover-order note in
[product identity](../product-enrichment/references/product-identity.md). A
group with only its own photos needs no reordering.

## Finish

The run is done once `run_read.run_context` has no pending images — the
approval (or discard) that settles the last pending image marks the run
`completed` automatically. After any partial or interrupted commit, verify
stock counts and idempotency via `run_read.proposals` (`resultDetail: "compact"`)
and batched `entity_read({ action: "list", input: { entity: "inventory", ... } })`
before resubmitting. Report items
committed, images skipped (with reasons), Products matched vs. created,
inventory received, and every open question (ambiguous ownership, unresolved
location, an unresolved `conflict`). Then check
`dataGap: product_unpurchased` — a photo-created Product left there is a
handoff to purchase-import, not a task this run repeats.

Do only the requested import: never infer prices, receipts, purchases,
vendors, or purchase relationships from a photo. A later receipt is handled
by `purchase-import`, which compares evidence before creating and matches the
same Product (see `dataGap: product_unpurchased`) using itemized order and
exact-variant evidence; it
handles settlement separately and creates no new inventory.

## Joining later evidence

Treat this run as the photo side of the [product identity
journey](../../../docs/guide/product-identity-journey.md). An agent may later find an
itemized retailer order through connected Gmail or a retailer account, and a
posted charge through a statement import. Only the order line can establish a
Purchase-to-Product relationship; the statement can settle that Purchase but
cannot identify the garment. Record uncertain Product matches with label,
color, size and source-image evidence under [open work](../../../docs/guide/work-queue.md#open-work).

Unique `proven` unbound order lines auto-bind on photo commit/update (and link
`sourceExpenseId`). For inferred matches, use `acceptedSourceLines`
(`sourceOrderId`, `lineIndex`) owned by the member to prepare and commit an
`attach_only` reconciliation (changing Product attribution without altering
Expenses or Inventory; empty means historical extraction is unknown). Follow
[purchase-import](../purchase-import/SKILL.md).
