# ADR 0033: Multi-source order convergence and Shop MCP

Status: Implemented. Amends [ADR 0007](0007-generic-entity-links-and-external-ids.md), [ADR 0011](0011-email-as-a-first-class-entity.md), and [ADR 0029](0029-evidence-facts-and-reconcilers.md) for multi-source order intake; scheduling and cursors were subsequently moved from Postgres `Pass` rows onto `RunDurableObject` and `HouseholdMachineryDurableObject` in [ADR 0034](0034-durable-object-run-actors-and-provider-gates.md).

## Context

Cubby's purchase pipeline assumes Gmail is the primary source of order details. Adding Shopify's hosted Shop MCP server (`https://mcp.shop.com`) gives Cubby structured Shopify merchant orders, variant identifiers, product images, active cross-store shipment tracking, and a coverage signal for missing Gmail imports.

Live probing against `https://mcp.shop.com` and `https://accounts.shop.app` established six constraints:

- The server speaks the same stateless MCP protocol version that Cubby already pins in `apps/web/src/server/domains/purchase-agent/service/cubby-mcp.ts`.
- `accounts.shop.app` has no dynamic client registration endpoint. It advertises Client ID Metadata Documents (`client_id_metadata_document_supported: true`), and Shopify's `@shopify/shop` CLI ships a pre-registered public `client_id` (`5c733ab2-1903-400a-891e-7ba20c09e2a3`) that works with OAuth device flow.
- `search_orders` returns `orders[]` with `source: "shopify"` or `source: "email"`, plus standalone `shipments[]`, capped at 10 items per page with no server-side source filter. `get_order` returns the same payload as `search_orders`.
- `source: "shopify"` orders include line unit prices, `gid://shopify/ProductVariant/...` IDs, `cdn.shopify.com` images, `seller.domain`, `seller.myshopify_domain`, `shopify_order_id`, a signed `permalink_url`, and one grand total. They omit printed merchant order numbers, tax, shipping, discount breakdown rows, and payment instruments.
- `source: "email"` orders omit totals and `payment_status`, so they cannot book spending, while still carrying merchant names, dates, and tracking numbers.
- `search_orders` enforces an HTTP 429 rate limit after roughly 10 rapid calls, and its base64 pagination cursor embeds every seen UUID, growing by about 520 bytes per 10 items.

## Decision

### 1. Data-driven order sources and dead-code removal

Declare one static `ORDER_SOURCE_DESCRIPTORS` table keyed by `importSourceKind` rather than scattering `sourceKind` branches across money, shipment, and coverage repositories. Each descriptor states four policies:

- `authorityTier`: `itemized_complete`, `itemized_lump_adjustment`, or `aggregate_only`.
- `purchaserProofBasis`: `direct_mail`, `authenticated_aggregator_account`, or `member_decision_only`.
- `shipmentTrust`: whether carrier claims need an embedded link proof and whether Run-bound background capture is allowed.
- `paymentProcessorHint`: optional bank processor tag such as `shopify` for matching tagged bank charges like `SP `.

Change `extractedOrderInput` in `packages/schemas/src/extracted-order.ts` from a required `mail` field to a discriminated `source` union so Pi and deterministic adapters share one source-agnostic writer contract. Delete retired `VendorAccount.cursor` fields and leftover `browser_order` writer shims before adding `shop_order`. Keep Shopify-specific parsing inside `apps/web/src/server/domains/shop/`.

### 2. Multi-source convergence and money booking

Update accepted-observation selection in `apps/web/src/server/domains/financial-transaction/repo/order-purchase-event.ts` to rank complete observations by `authorityTier` before `createdAt`. A complete itemized breakdown with no lump `other_adjustment` outranks a lump-adjustment source regardless of arrival order, while `createdAt` breaks ties within the same tier.

Emit the difference between a Shop order total and its line sum as a signed `other_adjustment` line, never `unclassified`, so booking completes without a paid classification call. Update `apps/web/src/server/domains/purchase-import/policy/retained-payments.ts` so one aggregate `{ total, tender: "unknown" }` payment row is compatible with any multi-leg payment set summing to the same total.

Compute the `SourceOrderObservation` checksum strictly from canonical financial order facts: seller, placement timestamp, currency, grand total, line items, unit prices, and quantities. Exclude `status`, `delivery_status`, and `fulfillment.events` so delivery polling never appends duplicate order observations.

### 3. Generic external identifiers for Purchases and Vendors

Extend `EXTERNAL_ID_KINDS` in `packages/schemas/src/external-id.ts` and regenerate the `EntityExternalId` database checks to add:

- `purchase` kinds: `platform_order_id`, `order_status_token`, and `invoice_number`. Keep `Purchase.orderId` as the primary printed merchant order number.
- `vendor` kind: `platform_shop_id`.

Carry a generic `orderAliases` array of `{ source, kind, value }` entries on `SourceOrderObservation` candidates so `payment-keys.ts` converges observations sharing a printed order number, a `platform_order_id`, or a stripped `/orders/<token>` status path. Strip `?key=` query secrets before storing or logging any `order_status_token`. Store Shopify variant IDs under the Vendor's existing `item_number` slot.

### 4. Aggregator purchaser proof and email-source linking

Add an `authenticated_aggregator_account` basis in `apps/web/src/server/domains/purchase-import/policy/purchaser-evidence.ts`. A `source: "shopify"` order synced from a member's own connected Shop account attributes automatically to that member's `ledgerPartyId`.

Keep Shop `source: "email"` records out of purchase booking, since they carry no totals or payment status. Still materialize them in `shopOrder`, link them to any matching existing `Purchase` and `Shipment` as a booking no-op, and emit unlinked ones as `OrderCoverageLead` targets for scoped Gmail import. When a real Gmail order email arrives for a `Purchase` already booked by a Shop `source: "shopify"` order, link it to the same `Purchase`: under `authorityTier`, a complete Gmail breakdown upgrades Shop's lump `other_adjustment` into exact tax, shipping, discount, printed `orderId`, and payment tender facts without changing total spend or creating a second `Purchase`, and becomes a booking no-op when Shop already had an exact line match with no adjustment.

### 5. Per-member external OAuth Durable Object and Postgres Passes

Extract a shared external OAuth session helper from `apps/web/src/server/ai/chatgpt/session.ts` covering serialized token refresh, `invalid_client` disconnection, and retry backoff. Key both Shop and ChatGPT connections per member `ledgerPartyId` so either household member can connect their own account.

Live probing on `cubby.nickysemenza.com` confirmed that `accounts.shop.app/oauth/authorize` returns HTTP 403 `invalid_client` for non-allowlisted CIMD URLs requesting `scope=personal_agent`, while Shopify's public CLI `client_id` succeeds via OAuth device flow. Cubby therefore uses the OAuth device flow exclusively and removed the rejected browser CIMD routes.

Keep OAuth credentials, pending device-login state, and a fail-fast HTTP 429 gate inside `ShopAccountDurableObject`. When Shop returns 429, record `retryAfter` and refuse callers immediately. Incremental sync watermarks, date-sliced backfill cursors (`filters.date`), and scheduling originally used Postgres `Pass` rows and `shop_sync` Runs and now run on `RunDurableObject` and `HouseholdMachineryDurableObject` per [ADR 0034](0034-durable-object-run-actors-and-provider-gates.md) while keeping quiet hours and Work queue visibility per [ADR 0025](0025-radical-simplification-of-background-work.md), [ADR 0029](0029-evidence-facts-and-reconcilers.md), and [ADR 0030](0030-bounded-windows-for-routine-background-work.md).

### 6. Materialized `shopOrder` entity, shipments, coverage, and MCP access

Materialize synced Shop records in Postgres as a read-only first-class entity, `shopOrder`. Do not hot-query Shop from the UI or store orders only inside a SQLite Durable Object. Declaring `shopOrder` as an entity provides web and native lists, filters, saved views, SQL joins to `Purchase`, `Vendor`, `Email`, `Shipment`, and `FinancialTransaction`, and read access for Pi codemode and external MCP clients through `entity_read`.

Add two narrow live Shop operations on Cubby MCP:

- One member-only, `openWorld: true` live Shop order read action that fails fast when the Durable Object gate is rate-limited.
- Shopify variant enrichment inside `product_enrichment_read` with `openWorld: true`.

Do not proxy unauthenticated Shop catalog search tools, `ask_business`, or any cart, checkout, or spend tool through Cubby MCP.

Add `shop_order` to `shipmentEvidenceSource` with Run-bound background authority so `filters.status: "in_progress"` polls ingest tracking snapshots from `source: "shopify"`, `source: "email"`, and standalone `shipments[]` into `ShipmentObservation`. Generalize `Mail coverage` in `apps/web/src/server/domains/purchase-import/repo/gmail/mail-coverage.ts` into cross-source `Order coverage`, using Shop's `source: "email"` orders as targeted Vendor plus date-window Gmail backfill leads.

### Out of initial scope

- Mapping Shop `adjustments[]` onto `Purchase` as expected refund rows.
- Proxying general Shop catalog search through Cubby MCP.

## Delivery sequence

1. **Convergence foundations and cleanup.** Remove `VendorAccount.cursor` and `browser_order` writer shims, make `extractedOrderInput` source-agnostic, extend `EXTERNAL_ID_KINDS` and `orderAliases`, add `ORDER_SOURCE_DESCRIPTORS`, ship authority ranking in `order-purchase-event.ts`, and teach `retained-payments.ts` about compatible unknown-tender aggregates. Verify with synthetic integration tests.
2. **Auth probe and shared OAuth helper.** Test live CIMD on `cubby.nickysemenza.com`, extract the per-member OAuth session helper shared by ChatGPT and Shop, and add `ShopAccountDurableObject`.
3. **Structured Shop intake and materialized `shopOrder` entity.** Add `shop_order` to `importSourceKind` and database CHECK constraints, add the `shopOrder` entity and `shop_sync` Run plus date-windowed `Pass`, and wire the deterministic Shop adapter with `authenticated_aggregator_account` purchaser proof.
4. **Shipments, coverage, and narrow live MCP actions.** Add `shop_order` shipment intake for `in_progress` polling, generalize `Mail coverage` into `Order coverage` with Shop email leads, and add the member-only live read and `product_enrichment_read` variant enrichment actions.

## Consequences

- Adding future API or export order sources requires one domain adapter and one entry in `ORDER_SOURCE_DESCRIPTORS`, without editing core booking or payment-matching branches.
- Existing multi-source Gmail and invoice-export orders benefit immediately from Phase 1 authority ranking and generic order aliases.
- If CIMD is rejected on `personal_agent` and Cubby falls back to Shopify's public CLI `client_id`, a future Shopify rotation will mark the Shop connection disconnected cleanly through the shared `invalid_client` handler without affecting stored Postgres history.
