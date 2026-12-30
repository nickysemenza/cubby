# ADR 0005: Image capture provenance derived from sightings, not stored per device

Status: Accepted

## Context

`Image.source` is set reliably only on URL-driven catalog imports;
`attach_files` drops the URL it was given, and native uploads never mark
`own`. Capture date, GPS, and camera are largely gone: the legacy iOS uploader
re-encoded originals to `photo.jpeg`, and web/Messages/AirDrop paths strip
EXIF on the way in. Where a photo came from, and who took it, is mostly
`unknown` today.

Attribution is also structurally one level too coarse. Photo Library sync
puts the same asset on a member's phone and their Mac — that is one photo,
reported twice, by one person. A photo one member texts another and both
save is one photo, reported by two people. A single `capturedByDeviceId`-style
column on Image cannot represent either case without either losing the second
report or forcing Image itself into a one-to-many shape it otherwise doesn't
need.

## Decision

Reviewed Image updates persist `source`, `sourcePageUrl`, `sourceAssetUrl` and
`sourceName` without replacing the uploaded bytes. Omitted provenance fields
remain unchanged; nullable source metadata may be explicitly cleared.

Image stays one row per stored pixel set. A new many-row `ImageSighting`
(`IMS-`) entity records each report of an image in a member's photo library
or cloud asset store — `(imageId, ledgerPartyId, assetKey)` unique, so a
repeat report from the same person's second device replaces the observation
columns on the existing row instead of duplicating it. A pure function,
`deriveImageCapture`, reduces an image's live sightings (and, failing those,
embedded EXIF) to the _derived_ fields stored directly on Image:
`capturedAt`, `capturedAtOffsetMinutes`, `captureLocation`, `capturePlaceName`,
`captureDeviceLabel`, `capturedByPartyId`, and a `captureAttribution` of
`none | derived | ambiguous | confirmed`.

The reduction rule, in order:

1. A `confirmed` attribution is sticky — a member's manual correction is
   never recomputed away.
2. A screenshot subtype on any sighting sets `source=screenshot` and clears
   capture attribution: a screenshot has no photographer, camera, or GPS.
3. "Strong" sightings — an import commit's own report, or a library-scan
   match close enough on perceptual hash (distance ≤ 2, or 3–6 with an aspect
   gate), always from a genuine on-device library (`sourceType=userLibrary`,
   never cloud-shared or iTunes-synced) — are grouped by reporting party. One
   party's group derives the capturer outright. Several parties' groups are
   scored (+3 a location, +2 a camera, +1 a HEIC/RAW filename, +1 the
   earliest capture, +1 the earliest library add); a unique maximum derives,
   a tie is `ambiguous` with no capturer until a member confirms one. A
   strong sighting also sets `source=own` — a member's own Photos library
   holding the pixels is the "camera roll means ours" rule, and it is how a
   legacy re-encoded upload regains its provenance from a later library scan.
4. No strong sightings but usable EXIF: capture fields come from EXIF, with
   no capturer — EXIF proves when and where, never who.
5. Neither: nothing new to derive. Evidence this function itself produced
   (a `sighting` basis) is retracted if its last supporting sighting is gone,
   rather than left stale; evidence from anything else — a manual edit, an
   import URL, EXIF, or future provenance analysis — is left untouched.
   A catalog or screenshot source classification also remains unchanged when
   no stronger sighting or EXIF evidence exists; a weak library sighting cannot
   establish household ownership of catalog pixels.

Every `ImageSighting` create, update, and delete re-runs this derivation for
its image in the same transaction, so an image's derived fields are never
stale relative to its own sightings for longer than that one write.

`Device` (`DEV-`) is the reporting party for a sighting's `deviceId` and is
itself a manifest entity (ADR-adjacent, delivered alongside): one row per
native install, optionally owned by a Ledger Party member. `ImageSighting`'s
owner resolves from the acting login through the member-login mapping when
not given explicitly; unlike Device ownership, an unlinked login is refused
rather than silently accepted, because there is no such thing as an unowned
photo-library report.

The original implementation declared both `Device` and `ImageSighting` as ordinary manifest entities
— generated columns, schemas, OpenAPI, Swift types, routes, editor, MCP
`entity` tool, filters, edges — rather than one-off tables. Hand-written code
is limited to the derivation function itself, the sighting adapter's upsert,
the photo-import commit's per-item `library` block, and (later PRs) EXIF
parsing and filename heuristics. The [amendment below](#amendment-sightings-are-not-entities) supersedes the entity treatment for sightings.

## Amendment: sightings are not entities

`ImageSighting` was first declared as an entity (`IMS-`). Nothing ever
addressed a sighting on its own — no route, link, search, or attachment — so
it is now a plain child table of Image: the rows and uuids are kept, the
shortcode, identity FK, identity triggers, and `Entity` rows are gone, and
`imageId` cascades on delete. The audit history of the former sighting
entities was moved onto the parent Image (`entityKind='image'`,
`changes.sightings[<sighting id>]`) before their `Entity` rows were deleted —
a deliberate exception to ADR 0006's "Entity rows are never deleted". Writes
go through the native `image.recordSightings` operation, which upserts on
`(imageId, ledgerPartyId, assetKey)` and audits onto the Image; the Image
detail reads its sightings from the child table.

## Consequences

- New edges: `ImageSighting → Image` (cascade on delete), `ImageSighting →
  LedgerParty` (block delete, repoint on merge), `ImageSighting → Device`
  (cascade on delete), `Image.capturedByPartyId → LedgerParty` (clear owner
  on delete, repoint on merge).
- `Image.source` gains `screenshot`; every hand-typed union mirroring it
  (transform/vendor mappers, the pending-upload UI state) needed updating
  alongside the generated one.
- `attach_files` defaults `source` to `catalog` when a URL drove the
  attachment and records `provenanceEvidence: {basis: "import-url"}`,
  participating in the same precedence order derivation respects.
- The glossary (now docs/guide/terminology.md) gains _Image Sighting_, _Capture Attribution_, and _Device_, and
  extends _Ledger Party_ to name it as the identity behind both.
- Not decided here: EXIF extraction itself (a server background task, PR6),
  `imageList` moving onto the generic `listScaffold` (PR3b, which is also
  what lets Image's manifest filters and data quality bind generically), and
  provenance-analysis heuristics (`classifyImageProvenance`, PR3b).
