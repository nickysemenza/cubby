# Recover orphaned R2 objects

The `Image` row is the only database record of an object's R2 key, and
`deleteStoredObjects` swallows failures by contract (a failed object delete only
strands bytes). Any path that removes rows without their objects therefore
creates orphans that are unrecoverable from the database — silently.

Recovery is a bucket listing, not a query:

1. List keys in bucket `cubby-media` under prefix `cubby/images/` using the
   Cloudflare CLI (`cf r2 objects list --bucket-name cubby-media --prefix cubby/images/`)
   or a temporary Worker/API listing script.
2. Subtract `SELECT key FROM "Image"` **including soft-deleted rows** — they
   still name their object.
3. Ignore non-`Image` prefixes that a naive full-bucket diff over-reports:
   `vendors/*` (vendor logos fetched by the vendor-logo action, referenced by
   URL convention rather than an `Image` row — in active use), `ai-input/*`,
   `order-mail-attachment/*`, and `order-mail-content/*`. Only `cubby/images/*`
   is a genuine Cubby `Image` orphan set.

The fastest existence check for one key is `curl -I $R2_PUBLIC_URL/<key>` — 200
means the object is still there.
