# Recover orphaned R2 objects

The `Image` and `ImageDerivative` rows are the database records of media
objects under `cubby/images/`, and `deleteStoredObjects` swallows failures by
contract (a failed object delete only strands bytes). Any path that removes
rows without their objects therefore creates orphans that are unrecoverable
from the database — silently.

Recovery is a bucket listing, not a query:

1. List keys in bucket `cubby-media` under prefix `cubby/images/` using the
   Cloudflare CLI (`cf r2 objects list --bucket-name cubby-media --prefix cubby/images/`)
   or a temporary Worker/API listing script.
2. Subtract both `SELECT key FROM "Image"` **including soft-deleted rows** and
   `SELECT key FROM "ImageDerivative" WHERE status = 'ready'` — both name live
   objects under `cubby/images/`.
3. Ignore non-`cubby/images/*` prefixes that a naive full-bucket diff
   over-reports:
   - `cubby/documents/*` (PDF manuals tracked in `Image`, indexed by AI Search)
   - `cubby/analysis-inputs/*` and `cubby/analysis-staging/*` (ephemeral vision
     renditions expired automatically by R2 lifecycle rules: 14d / 1d)
   - `cubby/upc-images/*` (cached UPC thumbnails referenced by `UpcLookupCache`)
   - `vendors/*` (legacy vendor logos — active ones are tracked in `Image`;
     new vendor logos write under `cubby/images/*`)
   - `ai-response-cache/*`, `order-mail-content/*`, `order-mail-attachment/*`,
     and `shipment-source-capture/*` (internal blobs kept outside `cubby/` so
     they do not trigger R2 event notifications or AI Search;
     `ai-response-cache/*` holds immutable versioned blobs referenced by
     `AiResponseCacheDurableObject` SQLite pointers)

The fastest existence check for one key is `curl -I $R2_PUBLIC_URL/<key>` — 200
means the object is still there.
