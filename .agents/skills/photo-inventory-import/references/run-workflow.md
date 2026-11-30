# Photo inventory run workflow

Coordinate one `photo_inventory` Run (`{{runId}}`) through Cubby MCP.
Activate the `photo-inventory-import` skill and apply its product identity,
grouping, ownership, and location rules.

1. In the hosted import agent, report preparing and call `claim_next_import_work`.
   An external Claude/Codex session uses the available MCP reads and proposals;
   it does not need hosted-only claim/progress tools. Pass `{{runId}}` as the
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
2. For each distinct item, call `run_read.product_candidates` with its
   observed name and brand text (`brandName`), working within the current page.
   Compare the physical variant to the returned
   Products. Prefer a matching Product with no own-item photo or earlier photo
   import, whether or not it has a vendor import or purchase. Read labels in
   context: fit text and a separate size marker can mean different things.
   Propose a strong existing match for human approval and state any uncertainty
   in its evidence. Leave genuinely ambiguous variants for the reviewer.
   For ordinary owned items, use the Run's receive intent and location; retain
   explicit reference, historical and already-counted exceptions. If the batch
   has no destination, propose receive without inventory and let the member
   choose the location once on web. Do not downgrade it to reference or turn
   the missing shared destination into a repeated identity concern.
3. Cover every pending image exactly once with `run.propose_groups`. Include
   `_runExecution: { run: "{{runId}}", operationId: <stable proposal id> }` on
   the mutation in an external member session (the hosted runtime supplies its
   private execution identity). Include each group's structured `review`
   decision, leaving ambiguous identity explicitly unresolved. Read `run_read.proposals` to check for conflicts and
   uncovered photos. The human approves groups; this agent does not call
   `run.commit_group`.
4. Once every photo is covered by a valid proposal, the hosted agent calls
   `report_agent_progress` with `phase: "awaiting_approval"` and
   `awaitingApproval: true`, then end this submission. The run completes after
   the human approves or discards the last group. If safe grouping is blocked,
   call `stop_import_run_for_review` with the exact open question. An external
   session reports readiness or the open question in chat, then stops before
   approval.

Use photos only to identify physical items. Retailer browsing and purchase
inference belong to the purchase workflow. Use Cubby MCP tools for records. For image inspection, open `run_read.run_context`
`viewUrl` (with `withImageUrls: true`) as host-supported image bytes; use the browser viewer only
when needed: screenshots can be blank or show the previous image before decoding finishes. Shell, SQL, scripts, and
arbitrary browser evaluation are outside the hosted run.
