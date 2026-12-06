# Photo inventory run workflow

Coordinate one `photo_inventory` Run (`{{runId}}`) through Cubby MCP.
Call `mcp__cubby__playbook` with action `get` and input name
`photo-inventory-import`. Use action `read` for referenced sections and apply its product identity,
grouping, ownership, and location rules.

1. In the hosted import agent, call `claim_next_import_work`.
   An external Claude/Codex session uses the available MCP reads and proposals;
   it does not need hosted-only claim tool. Pass `{{runId}}` as the
   public run code to `run_read.run_context`. It returns the owner, structured
   capture defaults (intent and optional storage location), notes,
   and one page of photos in capture order with their analysis summaries.
   Hosted agents use `remaining: true` without a cursor: this returns uncovered
   photos and the saved mutable `boundaryGroup`. Publish each page's groups,
   including its last provisional group, with `boundaryGroupKey` naming that
   group. Extend it if the next page continues the same item; set the key to null
   when the boundary is resolved. Reload remaining photos after each publication
   and after a lost reply. An oversized boundary stays saved for member review
   when `boundaryReviewRequired` is present; continue the uncovered photos.
   External sessions keep ordinary full-scan pagination, passing `nextCursor`
   as `cursor` until null and holding the last group across page boundaries.
2. Prefetch exact-ID and title candidates across all distinct items on the
   current page in one `product_enrichment_read.bulk_product_candidates` call
   (or in Code Mode), then call `run_read.product_candidates` for items needing
   purchase, own-photo, earlier photo-import, and inventory evidence.
   Compare the physical variant to the returned
   Products. Prefer a matching Product with no own-item photo or earlier photo
   import, whether or not it has a vendor import or purchase. Read labels in
   context: fit text and a separate size marker can mean different things.
   Select the existing Product when the exact variant is proved. Record competing
   variants in the evidence.
   For ordinary owned items, use the Run's receive intent and location; retain
   explicit reference, historical and already-counted exceptions. If the batch
   has no destination, propose receive without inventory and let the member
   choose the location once on web. Do not downgrade it to reference or turn
   the missing shared destination into a repeated identity concern.
3. Cover every pending image exactly once with `run.propose_groups` using `resultDetail: "compact"`. Include
   `_runExecution: { run: "{{runId}}", operationId: <stable proposal id> }` on
   the mutation in an external member session (the hosted runtime supplies its
   private execution identity). Include each group's structured `review`
   decision. Read `run_read.proposals` with `resultDetail: "compact"` to find
   conflicts and uncovered photos. When the member requested direct commit,
   use `run.commit_group` for resolved groups.
4. Account for every pending photo. Read back saved proposals or committed
   groups. If the hosted Run cannot proceed, call `stop_import_run_for_review`
   with the exact open question.

Use photos only to identify physical items. Retailer browsing and purchase
inference belong to the purchase workflow. Use Cubby MCP tools for records. For image inspection, open `run_read.run_context`
`viewUrl` (with `withImageUrls: true`) as host-supported image bytes; use the browser viewer only
when needed: screenshots can be blank or show the previous image before decoding finishes. Shell, SQL, scripts, and
arbitrary browser evaluation are outside the hosted run.
