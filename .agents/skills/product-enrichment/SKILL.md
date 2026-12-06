---
name: product-enrichment
description: Research missing Product identity, identifiers, metadata or a representative image, or correct a Product from source evidence.
---

# Enrich Cubby products

Research the exact variant and use [session authority](../../../docs/guide/work-queue.md#session-authority).
Read back stored results and provenance.

## Worklist and read shape

Direct member MCP edits need no leased Member session; for multi-worker sweeps, assign disjoint record sets (optionally grouping a batch via [record-work](../record-work/SKILL.md)).

For member-input triage, `machinery_read.needs_you` pages the kernel's record
gaps with `pageSize` and `cursor`; `machinery_read.read` shows a record's complete
evidence and actions. Research backlog uses the entity's `research-queue` saved
view. Use the [open work rules](../../../docs/guide/work-queue.md#open-work) for unsettled facts.

Use supplied `PRD-` identifiers regardless of inventory. Enrichment never decides whether an import line becomes a Product, never receives inventory, and never invents a price or date (unknown cost is an Expense with `cost: null` and no `date`). Every read tool (`entity_read`, `entity_graph_read`, `field_explanation`) takes uniform `{ action, input }` with `{ entity, id }` selectors and supports `action: "describe"`. For a backlog, call `entity_read` with `{ action: "list", input: { entity: "product", sort: [{ orderBy: "dataQuality", direction: "asc" }], resultDetail: "compact", pageSize: 25 } }` so records with the most missing checks appear first. Filter by `filters.dataGap` (`product_brand`, `product_external_id`, `product_category`, `product_price`, `product_image`, `amazon_asin`) to prioritize identity over photos. Lead with distinct Product IDs, use `product_enrichment_read.bulk_product_candidates` to deduplicate repeated titles/SKUs across a batch (with per-target `targetProductId` ownership and Vendor issuer info), and use `cubby call --batch` or Cloudflare Code Mode (`codemode`) to collapse repeated reads before writing. Start with compact/summary reads and fetch full records only for active candidates. Any nonblank `model` or live external ID satisfies `product_external_id`, so do not chase a second identifier just because the other field is empty.

A Product with `commodity: true` is interchangeable goods bought from any seller
with no single listing (loose produce, bulk meat or fish, herb bunches); the
brand, Identifier, Amazon ASIN and item-image checks do not apply to it. Set it only when
that holds for every purchase on the Product: an unbranded good with a real
listing (a cable, a mop pad) is not a commodity. An unknown brand stays
`brandId: null` so the gap remains visible. Select the system Generic / Unbranded
Vendor only when the item is explicitly unbranded; that selection does not set
commodity or waive identifier research.

### Product quality rules

Brand, Identifier, and Category checks flag only active (≤1 year, non-consumable),
stocked/stock-tracked, recurring (>1 acquisition), or durable goods (skipping
one-off consumables, historical non-stocked items >1 year old, `commodity: true`,
services, and `misc:` collections). Missing images (`product_image`,
`product_display_image`) are optional polish and do not block `research-queue`.

Read a candidate immediately before every write. `imageCount` is the complete
attachment count used by upload preconditions; `itemImageCount` and
`labelImageCount` describe the split. A label-only Product still needs an item
photo. Existing own photos or labels do not disqualify a Product from catalog
enrichment. Inspect source, purpose, identity evidence, and current order before
adding another image; skip redundant catalog views.

## Research and identity

Search uploaded manuals with `search_read.documents` (verify filename, Product, and quote) and call `image_read.read_document_text` on the `IMG-` code for up to 30,000 characters. For public manufacturer or retailer URLs, call `product_enrichment_read.fetch_page_markdown` (`{ productId }` or `{ url }`) first — it returns a typed `{ outcome: "ok", markdown, ... }` or `{ outcome: "unavailable", reason, nextAction }` workflow outcome without throwing on expected blocks (`missing_public_url`, `bot_blocked`, `js_shell_or_empty`, `timeout`). Verify the final URL and variant when `outcome === "ok"`, and escalate to signed-in Chrome when `nextAction === "use_signed_in_chrome"` or key evidence is missing.

Park last. Attach any proved image and write the sourced facts before recording a research wait.
An image attached after parking reopens the check.

An unidentified free packet or replacement part can retain a Product for the
supported item identity while its variety, model or maker remains unknown.
Use a descriptive name such as "Unidentified free seed packet"; keep the
retailer in purchase provenance rather than inferring a packet brand. A generic
free-gift SKU or compatible tool model is not an exact item identifier. After
exhausting available originals and member knowledge, record the missing checks
with `data_exception.set_exception` and reason `research_not_identifiable`.
Name the sources checked. New evidence on that Product reopens the check.
Preserve zero cost,
source quantity and existing stock; binding a Product never receives it.

For branded seed packets, `brandId` references the packet brand established by the
packet or exact product source. A credited seed grower stays in the research notes;
it does not replace the packet brand, and a retailer's name alone does not
establish it. When the brand is unclear, keep the current reference or leave it
null and report the gap. Resolve a proven brand against Vendor names and aliases;
reuse an unambiguous identity or create the missing Vendor, then write its code
to `brandId`. A related corporate identity or shared website does not prove a match.

Start with recorded public URLs (`product_enrichment_read.fetch_page_markdown` with `{productId}` or `{url}`) before signed-in Chrome. When order history, purchaser proof, or login is needed, recover the original order Email via
[purchase mail](../purchase-import/references/order-mail.md#recover-an-original-for-interactive-research),
follow its order-line links, and follow
[retailer browser evidence](../record-work/references/retailer-browser-evidence.md)
in the member's Google Chrome (preferring persistent CDP over `127.0.0.1:9222`,
falling back to computer use) for exact order history,
order detail, and the retailer's own search and listings. Check signed-in state
live: verify order history loads when signed in, or ask the member to sign in
and wait when signed out instead of attempting login, bypassing a CAPTCHA, or
pivoting to general search. Keep a signed-out retailer and an unavailable
browser host distinct from an unavailable exception, and preserve source/tool
rules in worker briefs. For receipt-titled items, retain the Purchase shortcode
and verbatim line in notes, then add the image and identifiers from the retailer
page. Use general public search only as fallback after the first-party route is
checked or the member changes scope.

Prove the exact variant before writing: exact retailer order detail and listing,
accepted purchased-item or existing external-ID URL, deterministic UPC lookup,
then manufacturer page. An Amazon ASIN can use `https://www.amazon.com/dp/<ASIN>`;
confirm the selected variant. General search and aggregators may locate a
primary page as fallback but cannot overwrite a populated fact. Never generate
an image with AI.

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
identifier kinds and issuer ownership.

Your writes are the member's: a supported value may replace an existing one, and
preserve useful prior research in notes with enough context to distinguish it. A
fact with no official source after searching gets a `data_exception` on that gap
(`reason: research_no_public_source`, with the sources searched in its note) so the record leaves the Research queue until new evidence changes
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
contract. Apply its obvious-duplicate merge rule, or route the unresolved pair
as open work, before enriching both records.

Set `kind` (`consumable` or `durable`) only when the published product or the
order context makes it clear; never guess, and leave it unset when uncertain. It
only informs project suggestions and is independent of `stockTracked`.

Change identifier slots with `entity.update product` collection patches on
`externalIds` (`{op: "add"|"replace"|"remove", key, value?, expect?}`) to preserve unrelated IDs; a full `externalIds` array replaces everything. Check `product_enrichment_read.external_id_collisions` (or `product_enrichment_read.bulk_product_candidates` with per-item `targetProductId` for a batch) before each new ID. Brand renaming never relabels an existing identifier tuple. Use the [identity merge proof](references/product-identity.md#either-side-first) for collisions and preserve the current owner until that proof passes. Note that `product_enrichment.verify_images` verifies R2 storage integrity independently of visual fit.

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
