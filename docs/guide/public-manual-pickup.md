# Public product manual pickup

A member can allow one runner to look up missing manuals for Products with a saved brand and model. Pickup starts disabled. The member confirms the exact public identifiers when queuing a case. The case stays attached to its Product and Run. The runner returns a PDF link for member review. The Product's manual gap stays open until the document is actually attached through the existing Product workflow.

Open **Research pickup settings** in **Work → Decide** or in a background Run’s diagnostics to manage permission and cases. **Revoke permission** is available whenever you have saved permission, even if the runner is offline or has changed. Revoking permission ends your pending searches and discards their leases. You can also hand back an individual case and continue through the Product in the UI or an authorized member MCP session.

On the member’s request, a direct MCP session can call `run.queue_manual` with the Product shortcode in `product` and the confirmed public `brand` and `model` in `identity`. Work uses the same operation. An existing matching case returns its Run shortcode. Check `run_read.work_snapshot` before acting. Only the web settings can change runner permission.

To take over one pending case, choose **Continue manually**. In a member MCP session, read `run_read.work_snapshot` and check that `publicManual.status` is `pending`. On the owner's request, call `run.hand_back_manual` with that Run’s `runId`. Both paths release the claim and reject late results. Read the snapshot again to confirm the status is `manual`. The saved permission and other cases stay in place.

If the saved brand, model, or Product revision changes, the previous candidate appears as historical evidence. You can queue a new search while the manual gap is open.

## Finish a manual search after handback

The Run keeps the handback decision. Check the Product’s current attachments before uploading anything. Any uploaded PDF closes the manual gap, so open the file and verify its purpose. A support page can list a service guide, safety leaflet and user manual for the same model.

1. Match the full model suffix on the manufacturer’s support page. If the PDF covers a series, keep the publisher’s link between the exact variant and the document. Check the contents for operating instructions.
2. In a member MCP session, read the Product with `entity_read.get` and `resultDetail: "full"`. If the manual is missing, use `image.attach_file` with the publisher URL, `sourcePageUrl`, `sourceAssetUrl`, a stable `idempotencyKey`, `expectedBytes`, `expectedSha256` and the current attachment count as `expectedImageCount`. Stop on drift.
3. Read back the Product. Verify the checksum, source links and original cover. Check the new attachment with `image_read.read_document_text`. A saved document and a searchable document are separate checks.

## Runner configuration

Production reads these three values from Secrets Store as `cubby_public_manual_runner_token`, `cubby_public_manual_catalog_base` and `cubby_public_manual_catalog_key`. On any other deployment, leave them unset until there is a trusted runner and an approved public source. Keep the setup across sessions.

- `PUBLIC_MANUAL_RUNNER_TOKEN` is a random 32-byte value encoded as lowercase hex with the prefix `cubby_manual_`. Provision it to Cubby and this runner only.
- `PUBLIC_MANUAL_CATALOG_BASE` is an HTTPS directory on the approved publisher or catalog host, for example `https://manuals.example.com/public/`. Provision the same base to Cubby and the runner.
- `PUBLIC_MANUAL_CATALOG_KEY` is either the literal `trusted-runner` for direct PDF references or the approved publisher's Ed25519 public key encoded as unpadded base64url DER SPKI. Provision the same key to Cubby and the runner. Keep the signing key with the catalog publisher.
- `PUBLIC_MANUAL_CUBBY_ORIGIN` is the runner's Cubby origin. An HTTP `127.0.0.1` origin is supported for synthetic local verification.

For direct references, set `PUBLIC_MANUAL_REFERENCE` on the runner only. Use a JSON object such as `{"brand":"Synthetic Tools","model":"SYN-100/05","pdf":"guides/tool.pdf"}`. Verify the manufacturer lists the document for that model. The runner claims only that brand and model. Cubby resolves the relative path under the configured directory. No catalog hosting or signing key is needed.

For signed catalogs, publish `index.json` under the public base as JSON. Each approved entry has `brand`, `model`, `documentId` and `signature`. The publisher signs the UTF-8 bytes of `JSON.stringify(["public_product_manual", catalogBase, brand, model, documentId])` with Ed25519 and encodes the signature as unpadded base64url. Use the canonical base with its trailing slash. The corresponding public PDF is at `manuals/<documentId>.pdf`. Entries should describe the exact manufacturer-approved manual for that model. Ambiguous or absent matches hand back for manual research.

Run one bounded pickup cycle with Node 26 using `node apps/web/tooling/research/public-manual-runner.ts` from the repository root. An external runner can schedule this command. The Worker declines unattended claims during household quiet hours. A lease lasts two minutes and one replacement attempt is allowed if the first expires.

Before retiring a runner or rotating its token, catalog base, or publisher key, have each member with saved permission select **Revoke permission**. This durably ends outstanding searches even if the runner has already gone offline. A replacement runner requires fresh consent. Cubby retires superseded grants when it processes an authenticated pickup request from the replacement. A configuration change that happens entirely offline is invisible to Cubby, so revoke explicitly before rotation or before restoring bindings that were removed without revoking permission. Opening settings only reads the saved state.

The runner uses its dedicated endpoint and no member credentials. Direct lookup sends the reference only to Cubby. Catalog lookup uses a credential-free GET of the approved index. It never follows redirects, downloads PDFs, evaluates catalog text, or calls member tools. Cubby checks the case identity and validates the signature in catalog mode.

## Local verification

From the repository root, run:

```sh
pnpm --dir apps/web test:postgres src/server/mcp/research-pickup.integration.test.ts
```

The suite uses an isolated synthetic PostgreSQL database, generates its own catalog key and runner token, and exercises the actual runner over loopback HTTP. It supplies signed fixture entries in memory. It checks the saved candidate and untouched Product attachments, denied reads and batches, approval scope, concurrent claims, expiry, replay, handback, revocation, quiet hours and late results after Product changes. It needs no Worker deployment or public catalog.
