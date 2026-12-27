# Upload local files

Use the member’s Cubby MCP session with access to the selected files. Check
the current `run` action schemas before uploading. Keep a local manifest with
stable batch and file IDs, file hashes, capture times and original positions.
Remove byte-identical copies before counting the batch. For a retry, reuse the
original client and batch IDs. Similar photos with different hashes need review.

1. Call `run.create_run` with a new UUID as `clientBatchId`, `imageCount`,
   and any known `ledgerPartyId`, `notes` and `defaults`. Choose `processor: "external"` to group in this
   session or `"cubby"` for hosted grouping. Retry creation with the same UUID.
   The first batch starts at position zero. For each additional batch call
   `run.admit_batch` and use its returned `positionOffset`.
2. Call `run.stage_upload` with the run and batch IDs. Send up to 20 files
   per call. For each item supply
   `clientId`, filename, content type, byte size, dimensions and SHA-256.
   Match results by client ID. Skip the PUT for `kind: "existing"`. For
   `kind: "upload"`, PUT the original bytes directly to each returned
   upload URL with the declared Content-Type. Keep signed URLs private.
3. Call `run.finalize_upload` for up to 20 files at a time. Preserve the client ID,
   image ID, hash and dimensions. Use the batch offset plus the original
   zero-based index for `position`. Supply `expectedCapture` when the file’s
   embedded EXIF time and UTC offset are known, for example
   `{"capturedAt":"2024-03-15T10:30:00-07:00","capturedAtOffsetMinutes":-420}`.
   Cubby checks both against the bytes. Never attribute exports to a device.
4. Reconcile the manifest with the saved run after an interruption. Retry
   missing uploads with their original IDs. Seal only the reconciled batch
   with `run.seal_batch` and its `clientBatchId`. Report skipped or failed
   files before continuing to grouping.
