# Photo inventory run workflow

Coordinate one `photo_inventory` Run (`{{runId}}`) through Cubby MCP.
Call `mcp__cubby__playbook` with action `get` and input name
`photo-inventory-import`. Use action `read` for referenced sections and apply its product identity,
grouping, ownership, and location rules.

1. In the hosted import agent, call `claim_next_import_work` once. The claim
   covers every page; claiming again makes the current page unwritable until it
   is reloaded. Claim again only when a refused write asks for it.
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
2. Prefetch exact-ID and title matches per page via
   `product_enrichment_read.bulk_product_candidates`, then call
   `run_read.product_candidates` when purchase, photo, or stock evidence is
   needed (inspect `proofTier` and `provenBasis`). Compare the physical variant
   to returned Products. Prefer a match with no own photo or prior photo
   import, regardless of vendor import. Read labels in context: fit text and
   size markers can differ. Populate legible structured fields (`brandId`,
   `model`, `color`, `size`, `sizeSystem`, `fit`, `materialComposition`,
   `careInstructions`) and
   verified `gtin_14` `externalIds` on `create` drafts so server pre-binding
   and later order convergence can prove exact variants deterministically.
   Select an existing Product when the exact variant is proved; record
   competing variants in evidence. Use the Run's receive intent and location
   for owned items while keeping explicit reference, historical, and counted
   exceptions. Without a destination, propose receive without inventory so the
   member picks once on web instead of downgrading to reference.
   Hold label-only or ambiguous photos in their own unresolved groups.
3. Cover every pending image once with `run.propose_groups` (`resultDetail: "compact"`).
   In external sessions include `_runExecution: { run: "{{runId}}", operationId }`
   and structured `review` decisions. A Run the member paused refuses proposals.
   Only when they ask this session to group it, add `takeOverPausedRun: true` to
   the first call: it stops the Run for review, retires the hosted coordinator,
   and needs a sealed upload with every pending photo described. Read `run_read.proposals` (`resultDetail: "compact"`)
   for conflicts and uncovered photos. Hosted Runs stop at proposals. Only a
   direct member session can commit a group on request.
4. Account for every pending photo. Read back saved proposals or committed
   groups. If the hosted Run cannot proceed, call `stop_import_run_for_review`
   with the exact open question.

Use photos only to identify physical items. Retailer browsing and purchase
inference belong to the purchase workflow. Use Cubby MCP tools for records. For image inspection, open `run_read.run_context`
`viewUrl` (with `withImageUrls: true`) as host-supported image bytes; use the browser viewer only
when needed: screenshots can be blank or show the previous image before decoding finishes. Shell, SQL, scripts, and
arbitrary browser evaluation are outside the hosted run.
