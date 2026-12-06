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

Group adjacent images into one physical item using capture order, OCR text,
and description together — a run of photos with consistent OCR
(a size tag, a care label) or matching description is one item; a jump in
subject is a new item. Every close-up of a size tag, care label, box, or
other identifying label is `purpose: "label"`, never `item`. Distinguish
`dupefile` (the same shot again), `additionalview` (another angle of the same
physical thing), and `physicalcopy` (a distinct owned instance) — only
`physicalcopy` changes inventory quantity; `dupefile` and `additionalview`
attach as extra `item` images on the same group, never as a second Product or
a quantity increase. Videos are unsupported: flag them as a skip; never treat
one as imported.

Name and match per [product identity](../product-enrichment/references/product-identity.md)
— its either-side-first contract governs every photo Product: `Brand Model —
Color, Size`, one Product per exact variant. Before creating, prefetch existing
matches in one batch for all distinct items on the current page via
`product_enrichment_read.bulk_product_candidates` (deduplicating repeated titles
and label barcodes/SKUs across the page), and call `run_read.product_candidates`
when purchase, own-photo, earlier photo-import, and inventory evidence is needed
for a candidate. Compare exact variant facts yourself; rank and absence of an
own photo are useful leads, not proof. Use `entity_read({ action: "resolve", input: { entity: "product", ... } })` or `search_read.similar` only
when the candidate response leaves a concrete identity question unanswered;
avoid repeating broad catalog reads for every photo of the same item. A
purchase-created Product without an own photo deserves close inspection even
when it came from a vendor import. An exact-variant identifier read off a label or box (UPC or a
per-variant SKU) that matches a candidate supports `existingId`; a style or
model number shared across sizes or colors only ranks candidates. Visible
brand, features, color and size can establish a variant together. Record
competing variants as unresolved. Create a Product when the catalog has no fit.

For apparel, use existing types under root `Apparel` (never create a new root,
group, or type; report unlisted types as gaps):

- **Shoes** (pair = quantity 1, never 2): Sneakers, Boots, Sandals, Heels, Loafers, Dress shoes, Slippers.
- **Clothes**: Tops, Shirts, Pants, Shorts, Jackets, Skirts, Sweaters, Dresses, Vests, Activewear, Underwear, Socks, Sleepwear, Swimwear, Hoodies & sweatshirts.
- **Accessories**: Bags, Jewelry, Scarves, Sunglasses, Belts, Hats.

Transcribe legible garment tag facts verbatim into `notes` (brand line, size,
fit such as "Slim"/"Relaxed", fabric composition, origin), separate from the
human-facing name (`Brand Model — Color, Size`, or `Gray crew-neck t-shirt — M`
when the tag is missing/illegible; never use a vaguer placeholder than visible
evidence supports). One exact variant (color + size) per Product; identical
copies share one Product with inventory quantity >= 2.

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
`{ kind: "create", create: {...} }`; `images` lists every attached image with
`purpose: "item"` or `"label"`; `skip` lists every rejected image (duplicate
file, unusable frame, video) with a reason — every image must appear in
exactly one of `images` or `skip`, across all proposed groups of the run.
Include `review` with the independent `observedName`, `unresolvedReason` (null
when there is no concern), and `stockIntent`: `evidence`, `counted`, `historical`, or
`receive`. An unresolved variant has an explicit reason; prose uncertainty
alone does not block approval. Choosing a catalog Product must not replace the
observed identity. Unknown brand/model alone need not block a distinct new item.
Record the evidence that resolves a concern with
`run.resolve_concern` `{ runId, groupKey, reply? }`: the original concern
and resolution provenance remain in `review.resolvedConcerns`. Product/draft
edits preserve concerns. To record a member's rejected candidate, use
`run.reject_candidate` `{ runId, groupKey, productId, operationId }`;
that Wrong Feedback suppresses the candidate for those photos through regrouping.
Read the server's `steps` and `blockedReason`; inference failure is retryable
and never blocks apply.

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

Candidate purchase lines and eligible unlinked Expenses expose
`acceptedSourceLines` selectors containing `sourceOrderId` and `lineIndex`.
Use only a known selector owned by the authenticated member; an empty array
means the historical accepted extraction is unknown and cannot authorize a
link. Prepare the shared source-order reconciliation with that `sourceOrderId`
and an `attach_only` resolution naming the existing Expense and approved
Product. Review the resulting ledger preview, then commit the accepted-source
review. This changes the existing line's Product attribution without creating
an Expense or receiving Inventory, and replay preserves that result. Follow
the [purchase-import skill](../purchase-import/SKILL.md) for the review workflow.
