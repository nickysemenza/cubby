# Product writes and images

Brand pages are authoritative for marketed brand, model, concise canonical
name, and evidence for an existing taxonomy choice. Do not silently add categories. Exact retailer pages are authoritative for UPC, retailer
SKU, exact image, and current direct offer. Record a current direct offer by
creating a `price` entity (`entity.create` with `entity: "price"`); Products
have no writable `price` field. Saved Prices enter the Product's unit price
average alongside purchases, and stand in for valuation when the Product has no
purchase. Never infer a price from a marketplace, crossed-out
price, aggregator, or receipt quantity. Nutrition decisions (`fdc_id` or
`labelNutrition`) belong to meal logging.

Normalize units before declaring size ambiguity (for example, 1.5 lb is 24 oz).
An inventory Location describes storage, not retail packaging. Verify the
single-item, component and multipack distinction before assigning an identifier;
never copy a parent package identifier onto a component. A current same-name
listing does not prove a historical generation or package size.

Product creates and updates accept `brandId`, a Vendor reference; `brandName` is
read-only display data. Search Vendor names and aliases before creating a missing
brand identity, and select the intended identity when matches are ambiguous.
Create a missing researched Product once with all proven metadata; creation
does not receive inventory.

Before writing, check for a merge candidate: a photo-created Product with a
matching vendor identity, or a purchase-created Product covering the same
item, means this Product should converge with the other side rather than be
enriched as if it stood alone. Confirm through `dataGap:
product_unpurchased`/`entity_read.resolve`, then follow
[product identity](product-identity.md) for merge proof and ambiguous pairs.

Record why in ordinary `notes`: preserve existing text and add useful URLs or
Cubby record shortcodes, relevant excerpts, observation dates and variant context.
Include `notes` inside the mutation's `data`; there is no separate citation input
on entity writes or image attachments. Read the saved notes back before reporting
the research as retained. Establish the purchased item →
selected variant → representative asset connection; a group-level image alone
does not prove the ordered variant. Cubby rechecks identifier ownership, gallery
count and image integrity; inspect per-item refusals and propose a match when an
identifier collides.

For identifier-only work, read the current collection, then use
`entity.update product` with explicit `externalIds` patch items. Add preserves
other values and the current primary; an empty source/kind slot selects its
first value. Make primary with an attribute replacement (`isPrimary: true`),
which demotes without deleting the old primary. Remove targets the exact
source/kind/externalId `key`; changing identity is an atomic remove-old/add-new
patch. `expect` contains baseline attributes such as `isPrimary`, never the old
identifier tuple. Include a URL expectation only when its stored value is known;
an ASIN's canonical display link is derived. Cubby checks every precondition
before changing anything, normalizes barcode kinds to canonical GTIN-14, keeps
other identifier values as written, and refuses an identifier another record
already owns. Full-array replacement is deliberate: preserve every intended ID
and remove MCP-only timestamps first.

For settled attachments, call `image.attach_file({items})`; every item supplies an
`entityId`, one `url` or `uploadId`, its idempotency key, a `source` (`own`,
`catalog`, or `unknown` — never omitted), and the freshly read
`expectedImageCount` for a Product gallery. This count includes all attachments,
including labels and PDFs. Use `itemImageCount` to find Products without item
imagery. Multiple files for one Product are dependent count changes, so prefer
separate target batches. Results preserve input indices independently; retry
only failed items after a fresh read, retaining their logical idempotency keys.
A count mismatch means the gallery changed.
Keep a write singular when it needs judgment during the mutation: a collision,
gallery drift, cover replacement, or fresh display-order decision.

Before attachment, compare the page and image with the standalone Product.
For discontinued hardware, legacy software, or subscriptions whose live manufacturer/retailer page has retired, check manufacturer asset CDNs (keyed to the exact SKU) and verified secondary or archival catalog sources (major retailer archives, hardware databases, Internet Archive, Wikipedia/Fandom, or receipt artwork) before giving up. Always inspect the pixels directly before attaching — reject "Image Unavailable" placeholders, multi-variant lineups, wrong-SKU listings, and lifestyle clutter.
Inspect pixels as well as persisted `source` and `purpose`: an unknown-source
catalog illustration is not an own photo, and a filename or generated image
description does not establish provenance. Preserve originals, labels, order
and cover intent; skip redundant or unsuitable catalog photos.
For a kit-packed component, establish its own model from its label or exact
maker component specification. The parent kit model never supplies that fact.
A proven identical standalone item can support a representative image,
disclosed in notes; its retail package identifiers do not transfer to the
component. Do not detach an old cover before a replacement is verified. Use URL
fetch unless the source blocks it, then use browser-downloaded bytes with the
correct MIME.

Assign a listing's UPC only when evidence establishes that the Product is that
same retail/package unit. A singleton removed from a multipack remains distinct
even if the seller offers no singleton page.

`product_enrichment.verify_images` returns the detailed Product per item.
Confirm the previous IDs survived, intended removals are absent, the new image
has a one-based display position and valid dimensions/MIME/SHA-256, and PDFs or
failed-integrity files remain non-displayable. Stop and report gallery drift on
any mismatch. A family image is allowed only when explicitly disclosed.

Image width/height describe encoded original bytes. Explicit verification can
normalize legacy swapped dimensions when the stored SHA-256 matches the exact
original; MIME, byte length and hash mismatches remain failures. After a repair,
read back the preferred own-photo cover, label gallery and inventory valuation.
For unrecoverable catalog assets, retain exact source evidence and the specific
image gap rather than attaching a guessed variant or repeatedly retrying an
unchanged blocked page.
