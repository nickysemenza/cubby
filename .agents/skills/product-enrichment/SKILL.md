---
name: product-enrichment
description: Burn down Cubby's Research queue - enrich Products with researched identity facts, notes and representative cover images using your own browser. Use for missing product metadata/images, specific Products from purchase import, or source-backed corrections.
---

# Enrich Cubby products

Research exact Product identity and representative images, then write them with
research notes with useful links and excerpts. This is Burn-down (ADR 0010): your Claude or Codex
session owns the browser, the searching and the judgment; Cubby owns ownership,
identifier collisions, image integrity and safe writes. Nothing researches
Products unattended, so an absent session leaves the Research queue as it is.
Verify what each write persisted before reporting success; a populated field
alone does not establish verification.

## Worklist and read shape

For a resumed backlog or delegated sweep, load
[resumption and worker handoffs](references/resumption.md) before assigning work
or mutating queue members.

For member-input triage, `machinery_read.needs_you` pages the kernel's record
gaps with `pageSize` and `cursor`; `machinery_read.read` shows a record's complete
evidence and actions. Research backlog uses the entity's `research-queue` saved
view. Public Product facts are shared work; private original/order/account work
follows current source ownership. Record supported values and their sources.
Keep uncertain Product facts in Agent work while another source can clarify
them. Name a missing fact in its Evidence wait.

Use supplied `PRD-` identifiers regardless of inventory. Enrichment never
decides whether an import line becomes a Product and never receives inventory.
Enrichment never invents a price or date; a historical acquisition of unknown cost is an Expense with `cost: null` and no `date`.
The Research queue is the `research-queue` saved view on Products (and on
Purchases and Expenses for import gaps). For a backlog, `entity_read.list product` with `sort=dataQuality` ascending puts the
records with the most missing checks first, in pages of 25. Every check counts
the same, so filter by `dataGap` to prioritize identity over a missing photo. Narrow to a specific gap with
`filters.dataGap` on a check id: `product_brand`, `product_external_id`,
`product_category`, `product_price`, `product_image`,
`amazon_asin`. Start with summary/count reads, then
request the relevant page; request full records only for candidates being
researched. The `product_external_id` check is the combined Identifier gap;
a model or any live nonblank external ID satisfies it, so do not research a
second identifier solely because the other field is empty.

A Product with `commodity: true` is interchangeable goods bought from any seller
with no single listing (loose produce, bulk meat or fish, herb bunches); the
brand, Identifier and `amazon_asin` checks do not apply to it. Set it only when
that holds for every purchase on the Product: an unbranded good with a real
listing (a cable, a mop pad) is not a commodity. An unknown brand stays
`brandId: null` so the gap remains visible. Select the system Generic / Unbranded
Vendor only when the item is explicitly unbranded; that selection does not set
commodity or waive identifier research.

Read a candidate immediately before every write. `imageCount` is the complete
attachment count used by upload preconditions; `itemImageCount` and
`labelImageCount` describe the split. A label-only Product still needs an item
photo. Existing own photos or labels do not disqualify a Product from catalog
enrichment. Inspect source, purpose, identity evidence, and current order before
adding another image; skip redundant catalog views.

## Research and identity

An unidentified free packet or replacement part can retain a Product for the
supported item identity while its variety, model or maker remains unknown.
Use a descriptive name such as "Unidentified free seed packet"; keep the
retailer in purchase provenance rather than inferring a packet brand. A generic
free-gift SKU or compatible tool model is not an exact item identifier. After
exhausting available originals and member knowledge, record the specific missing
facts with `data_exception` instead of repeatedly researching them. New relevant
evidence invalidates the exception and reopens the gap. Preserve zero cost,
source quantity and existing stock; binding a Product never receives it.

For branded seed packets, `brandId` references the packet brand established by the
packet or exact product source. A credited seed grower stays in the research notes;
it does not replace the packet brand, and a retailer's name alone does not
establish it. When the brand is unclear, keep the current reference or leave it
null and report the gap. Resolve a proven brand against Vendor names and aliases;
reuse an unambiguous identity or create the missing Vendor, then write its code
to `brandId`. A related corporate identity or shared website does not prove a match.

Start with the purchased item: recover the original order Email through
[purchase mail](../purchase-import/references/order-mail.md#recover-an-original-for-interactive-research),
follow its order-line links, then inspect the member's authenticated order
details/history in your browser. Exhaust those recovery paths before assuming
only a name is available.
Keep the member's source/tool restrictions in every worker brief. A logged-out
public preview does not establish that authenticated evidence is unavailable;
check the requested signed-in browser live. Missing browser tooling is an
execution limitation, not evidence for an unavailable exception.
Do not begin with generic name search when usable purchase sources exist. For groceries and other receipt-titled items, the purchase's own receipt or
order-page line is identity evidence: retain the Purchase shortcode and the
verbatim line in notes; a retailer page then adds the image and identifiers. Use
broader search for unavailable sources or facts those sources cannot establish.

Prove the exact variant before writing: accepted purchased-item URL, existing external-ID URL, deterministic
UPC lookup, manufacturer page, then exact retailer page. An Amazon ASIN can use
`https://www.amazon.com/dp/<ASIN>`; confirm the selected variant. General search
and aggregators may find a primary page but cannot overwrite a populated fact.
Never generate an image with AI.

Record only published evidence: add UPC/EAN/ISBN/GTIN through the typed
`externalIds` collection, preserving leading zeroes in source evidence. Add
Amazon ASIN as `amazon`/`asin` and retailer SKUs in their typed slots. A proven
exact-variant maker part uses `manufacturer_part` with its established issuer source;
a shared family/style code stays descriptive in `model`. An unclassified printed
code stays in evidence until its meaning is established. Use lowercase kebab-case
source slugs. A source/kind/
external-ID tuple has one live owner; do not invent, relabel, or choose between
variants. A fact with several plausible candidates keeps its gap open, with the
candidates and their sources in the record's notes; it is never an exception.

Connect the ordered item to the observed selected variant. Preserve useful
links or Cubby record shortcodes, excerpts, field/variant context and observation
dates in the Product's ordinary `notes`, alongside existing note text. These are
editable research notes, not proof that a field remains current. Quote the
relevant text, not the page; screenshots and full HTML are optional. Structured
Product data is useful evidence; visible content and selected-variant state can
also establish facts when JSON-LD is missing or describes a group. A quotation
establishes what was observed, not which purchased variant it belongs to. Preserve
identifier kinds and issuer ownership. An identifier another Product owns
requires review, never reassignment.

Your writes are the member's: a supported value may replace an existing one, and
preserve useful prior research in notes with enough context to distinguish it. A
fact with no official source after searching gets a `data_exception` on that gap
(`reason: unavailable`, its note naming what you searched: "searched, not
available") so the record leaves the Research queue until new evidence changes
it; do not loop on unchanged failures. The same rules cover a Vendor's website
and logo gaps: the Vendor's own site and its own logo image, found by search,
fill them; a Vendor with no official site found gets the exception, and several
candidate sites keep the gap open with the candidates in its notes. Promote a verified image
to cover only over a provisional import thumbnail, preserving own photos,
member-selected gallery order and unknown historical cover intent;
`source: catalog` alone never authorizes promotion.

Read [source mechanics](references/sources.md) only for the source in hand.
Record what you learn about one Vendor's orders or identifiers in that Vendor's
`agentHints.notes` in Cubby, not in these references ([Learn a vendor](../purchase-import/SKILL.md#learn-a-vendor)).
Read [write and image rules](references/writes-and-images.md) when preparing a
write, collision, batch, kit, replacement, or verification.

## Write safely

Before enriching, check whether this Product has a merge candidate on the
other side (a photo Product for a purchase-created one, or vice versa) per
[product identity](references/product-identity.md)'s either-side-first
contract. Apply its obvious-duplicate merge rule or propose the unresolved pair
with `product_enrichment.propose_product_match` before enriching both records.

Set `kind` (`consumable` or `durable`) only when the published product or the
order context makes it clear; never guess, and leave it unset when uncertain. It
only informs project suggestions and is independent of `stockTracked`.

Change identifier slots with `entity.update product` collection patches on
`externalIds` (`{op: "add"|"replace"|"remove", key, value?, expect?}`), which
preserve unrelated IDs; a full `externalIds` array is a deliberate complete
replacement. Check `product_enrichment_read.external_id_collisions` before each new ID. Only an
exact-variant part number goes in as `manufacturer_part` under its registered
issuer source; a family/style number stays in `model`. Brand renaming never
relabels an existing identifier tuple.
A collision needs the identity reference's proven merge or human review,
never a silent identifier reassignment.

Research individually, then batch settled writes: collision checks up to 100,
metadata/identifier/image writes up to 50, image verification up to 20. Each
item has its own precondition and idempotency key. Re-read and re-decide a
failed item; do not increment a stale image count.

For one cover, choose a clean exact manufacturer asset or exact retailer asset.
Reject lifestyle, bundle, watermarked, thumbnail, and unproven-variant images.
Keep catalog evidence with `source: catalog`, `sourcePageUrl`, `sourceAssetUrl`,
and `sourceName`; retain own photos as `source: own`, and use `unknown` only
when the provenance is unavailable. On Product attachments, set `purpose` to
`item` or `label`. Attach once with a fresh product read, `expectedImageCount`,
and a deterministic per-product key. Explicitly select the verified exact-product
catalog overview as the cover only when the Product has no own item image;
otherwise append the catalog image after the own item image (see
[product identity](references/product-identity.md) on belongings cover order)
and preserve our photos and labels. Later
manual order remains authoritative until another explicit replacement. Schedule
original analysis and useful item cutouts through `image.schedule`;
skip label cutouts and already-transparent assets, preserve pairs, and let
pending/failed processing fall back to the original. Verify every mutation, including retained
identity facts, gallery order, cover, display position, integrity metadata, and
exact variant.

## Report

Return one compact row per candidate with identity, retained sources, changed
and verified matching fields, image result, and the explicit outcome: verified,
partially verified, researched with gaps, ambiguous, temporarily blocked, or no
source found. Distinguish execution finishing from the Product being verified.
State remaining identity and image gaps and any review proposal separately.
