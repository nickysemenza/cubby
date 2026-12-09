# Email Processing, Package Tracking, and Universal Operator Inspector Plan

Comprehensive multi-front execution plan consolidated into **2 PRs** (PR 1: Backend Email, Tracking, Link Scraping & Convergence; PR 2: Universal Operator Inspector Ethos & Delivery UX) across web and Apple.

**Execution constraint:** Delegate all mechanical implementation work to `model:claudeAgent/claude-opus-5-5`. Ship in **2 consolidated PRs** (PR 1 lands and deploys urgent backend fixes + live backfill with no Apple CI wait; PR 2 lands the full Web + Apple Operator Inspector & Delivery UX in one pass with one TestFlight trigger), following `AGENTS.md` checks (`pnpm generate`, `pnpm exec oxlint .`, `pnpm --dir apps/web run typecheck:app`, `pnpm exec oxfmt --check`, targeted `vitest`, and `pnpm apple check lint` for Apple edits) and live production verification after each deploy.

---

## 1. Forensic Production Baseline (Measured 2026-12-09)

Measured directly against production Neon Postgres (`purple-wildflower-50486824`) and the current codebase:

- **Email pipeline stall:** Last 7d `mail_import` had 709 completed runs with 10 imported, 71 updated, and **1,033 skipped (92.7% skip rate)**, plus 32 `agent_transient` failures. Last 7d `mail_discovery` had 105 completed vs 53 failed. Last 30d `Email` has **205 `related`+`unsettled`** (vs 99 `completed`), **190 `unrelated`+`pending`**, and **42 `uncertain`+`unsettled`**.
- **Quote-proof verifier bug:** `apps/web/src/server/domains/purchase-import/service/gmail/uncertain-mail-decision.ts:126` rejects any quoted substring occurring more than once (`body.indexOf(quote, start + 1) >= 0`). Killed **25 emails in 14d**, including Misen `EML-EK5SM`, Target order confirmation `EML-47Y5G`, FedEx `EML-MM7D5`, and Barry's `EML-AA6RV`.
- **Carrier recognition & `pi-write-scope` wall:** `apps/web/src/server/domains/shipment/repo/carrier-recognition.ts` only recognizes 4 carriers (UPS, FedEx, USPS, OnTrac) and omits FedEx 12/15/20-digit patterns. `apps/web/src/server/mcp/pi-write-scope.ts:832-875` (`verifyClaimedPackages`) refuses `shipments.record` with `MACHINERY_DECISION_NOT_OFFERED` whenever a tracking number isn't in the 4-carrier `email.trackingKeys` list (`TBA...` Made In, `1LS...` Lululemon, `CR...` Misen/GOFO, click-wrapped FedEx `552726344800` Target) or when a delivery email omits the tracking number (`EML-F28XA`, `EML-A9AV9`, `EML-EB584`, `EML-CSTHS`, `EML-BJG4F`).
- **Passive shipment decay:** Out of 2,955 Shipments, only **784 (26.5%)** ever reached `delivered` (1,164 stuck at `vendor_shipped`, 662 `unknown`, 155 `label_created`, 97 `out_for_delivery`, 55 `in_transit`). **974 of 1,422 (68.5%)** Shipments in the last 30d have `carrierId IS NULL`.
- **`shop_sync` stalled 3+ days:** `RUN-KNB7H` (Dec 7) and `RUN-89NX6` (Dec 8) hit `stale_run_reaped`; `RUN-DEPJY` (Dec 9) is stuck `running` with `failureCode: "rate_limited"`, `upstream429Count: 0`, `localDeferralCount: 4`. Meanwhile `apps/web/src/server/domains/shop/policy/shipments.ts` discards `fulfillment.expectations` (ETA windows) and `fulfillment.events[].line_items` (per-parcel items).
- **Four concrete user-reported examples to verify end-to-end after backfill:**
  1. **Misen (`EML-EK5SM`, `PUR-3DNJJ`, `SHO-W9QX2`, `SHIP-2PZ4W`):** Unwrap Klaviyo tracking button (`ctrk.klclick1.com/l/...`), resolve UPS tracking number via public tracking page / Shop refresh, recognize `GOFO (formerly Cirro)` on `SHIP-2PZ4W`, link `#1759198` to `PUR-3DNJJ`.
  2. **Target (`EML-F28XA`, `EML-A9AV9`, `EML-5AYNC`, `EML-47Y5G`, `SHO-92MWY`, `SHIP-3X3QW`):** Re-classify confirmation `EML-47Y5G`, mark `SHIP-3X3QW` (`FedEx 552726344800`) as `delivered` via order-level match (`#912004030496432` + vinyl item), and derive `effectiveDeliveryStatus = "delivered"` on `SHO-92MWY` and its Target `Purchase`.
  3. **Made In (`EML-EB584`, `EML-BMHUB`, `EML-ED5MX`, `PUR-SM9ZT`, `SHO-BTHPG`, `SHIP-8THRT`):** Recognize `TBA337178740409` as Amazon Shipping / Swiship, bridge Shopify internal ID `19136727908431` with `#2479511` on `PUR-SM9ZT`, mark `SHIP-8THRT` as `delivered`, derive `effectiveDeliveryStatus = "delivered"` on `SHO-BTHPG` and `PUR-SM9ZT`.
  4. **Amazon just-delivered (`EML-BJG4F`):** Recover from `RUN-X9YZA` `agent_transient` failure, record `delivered` observation on the matching Shipment.

---

## 2. Locked Architectural Decisions

1. **No carrier APIs:** Rely strictly on **Email + Shop + public tracking page fetches**. Do not integrate UPS/FedEx/USPS developer APIs or paid aggregators.
2. **Cross-source delivery truth:** Preserve `ShopOrder.deliveryStatus` as the raw upstream Shop snapshot. Derive unified `effectiveDeliveryStatus` on `ShopOrder` and `Purchase` from their linked `Shipment`s.
3. **Public tracking-link unwrapping & scraping:**
   - Unwrap ESP tracking redirects deterministically at email ingest (SSRF-guarded, no cookies, max 5 hops, allowlisted tracking anchors/domains only — never click unsubscribe, cancel, edit, login, or review links).
   - Scrape allowlisted merchant portals & friendly last-mile pages (**Shopify order status `/orders/<token>`, Narvar, Malomo, Wonderment, AfterShip, Route, Cirro/GOFO, Swiship, OnTrac, UniUni**) via Cubby's existing `fetchPageMarkdownWithBrowserFallback` (`apps/web/src/server/clients/scraper.ts`), storing captures as `ShipmentEvidenceSource` `kind: "tracking_page"`. Skip bot-hostile UPS/FedEx/USPS web pages.
   - Re-poll active/label-pending tracking pages on a decaying cadence (`6h -> 12h -> 24h`, capped at 14 days) until delivered.
   - Extract deterministically first (JSON-LD, embedded portal state, tracking regexes), falling back to a single fast-tier structured LLM extraction when valid Markdown has an unknown layout.
4. **Order-level delivery matching (when tracking number is omitted):** Auto-apply when unambiguous — either (a) exactly 1 non-delivered `Shipment` on the order/`ShopOrder`, or (b) email item names uniquely match 1 `Shipment`'s `ShipmentItem`s. Otherwise attach the email to the `Purchase` and surface a 1-click choice in the Operator Inspector / Needs You rather than guessing.
5. **Email fast-path & noise pruning:**
   - Add a deterministic ingest fast-path (Schema.org JSON-LD `ParcelDelivery`/`Order` + deterministic USPS Informed Delivery / UPS My Choice / FedEx Delivery Manager parsers + exact tracking-number status updates) that writes `ShipmentObservation`s directly without spinning up a Pi run. Keep hourly Gmail sync for now (defer Pub/Sub push).
   - Prune false-positive rules (remove review-request inclusion from `mail.ts:22`; exclude Monarch echoes, OAuth sharing alerts, account-deletion notices, statement-available notices, zero-detail thank-you fluff) and allow the Pi agent to dismiss confirmed non-actionable emails out of `unsettled` (retaining audit history).
6. **Adjacent post-purchase lifecycle:** Handle **order delay notices** (flag delayed status + ETA update), **return-label shipments** (`purpose: "return"` auto-linked to original `Purchase`), and **refund/cancellation emails** (auto-linked to `Purchase` reconciliation).
7. **Backfill & stale shipments:** Backfill carrier recognition across all Shipments, re-process the last 30d of unsettled/proof-failed emails, and mark shipments with >30d since last scan/ETA as `stale`/`archived` so they drop out of Active views.
8. **Notifications & Inventory handoff:** Update existing Apple Delivery Live Activity (`DeliveryLiveActivityWidget.swift`) and send push notifications on `out_for_delivery` and `delivered`, with a one-tap `"Receive into Inventory"` CTA for linked stock-tracked `Product`s (never silent inventory writes).
9. **Universal Operator Inspector (Cubby Ethos):**
   - Formalize `<entity>.operator` as a standard slot on Cubby's existing `EntityReport` system (`EntityReportSlot` on web + `ReportSlotView.swift` on Apple), so both clients render from one typed server contract.
   - Render collapsed by default as an `"Operator"` disclosure section at the bottom of every entity detail view, **auto-expanded whenever the record has a warning, failure, or stalled state**.
   - Ship the generic framework + ethos rule/doc + **full deep pipeline inspectors across ALL automated entities** (`Email`, `Shipment`, `ShopOrder`, `Purchase`, `FinancialTransaction`, `SourceTransactionRecord`, `Product`, `Image`, `Recipe`, `Vendor`) plus an automatic baseline Operator Inspector for every other entity.

---

## 3. Two-PR Consolidated Execution Plan

### PR 1 — Backend Email Pipeline, Public Link Scraping & Tracking Convergence (Waves 1 + 2)

Ships all server/schema/worker fixes, link unwrapping, tracking-page scraping, noise pruning, and post-purchase lifecycle in **one migration, one `pnpm generate`, and one deploy** (no Apple edits), followed immediately by live production backfill.

#### Part 1A — Stop the Bleeding & Core Convergence

1. **Fix quote-proof verifier (`apps/web/src/server/domains/purchase-import/service/gmail/uncertain-mail-decision.ts`)**
   - Remove the duplicate-substring rejection (`body.indexOf(quote, start + 1) >= 0`). Match first occurrence with fallback whitespace/curly-quote normalization so repeated subjects, order numbers, and dates verify cleanly.
   - Bump `uncertainMailFeature.promptVersion` so cached failed proofs can re-run.
2. **Expand carrier recognition & relax `verifyClaimedPackages`**
   - Update `packages/schemas/src/shipment-fields.ts` and `apps/web/src/server/domains/shipment/repo/carrier-recognition.ts`:
     - Add carrier patterns, hosts, and families for **Amazon Shipping / Swiship** (`TBA`/`TBM`/`TBC`, `swiship.com`, `track.amazon.com`), **GOFO / Cirro** (`CR...`, `GFUS...`, `cirrotrack.com`, `gofoexpress.com`), **LaserShip / OnTrac** (`1LS...`, `lasership.com`), **UniUni** (`UUS...`, `uniuni.com`), **DHL / DHL eCommerce** (`dhl.com`), **SpeedX**, **Veho**, **BetterTrucks**, **Pitney Bowes**, **GLS**, and context-gated **FedEx 12/15/20-digit** numbers.
     - Relax `carrier-evidence.ts` so valid tracking numbers paired with carrier wording across multi-line/table layouts (not only single-line `^carrier: tracking$`) resolve without false carrier-evidence conflicts.
   - Update `apps/web/src/server/mcp/pi-write-scope.ts` (`verifyClaimedPackages`):
     - Verify tracking numbers against literal normalized presence in the claimed Email's retained text/links (not only the narrow pre-extracted 4-carrier `trackingKeys`).
     - Permit order-level shipment updates without a reprinted tracking number when the server proves an unambiguous single active `Shipment` match (Rule A8: unique non-delivered Shipment on the Purchase/ShopOrder, or unique item-name match via `ShipmentItem`).
3. **Fix `shop_sync` pacing deadlock & extract full Shop fulfillment data**
   - Diagnose and fix `ShopAccountDurableObject` (`apps/web/src/server/domains/shop/operations/durable-object.ts`) where `RUN-DEPJY` accumulated `localDeferralCount: 4` with `upstream429Count: 0` and prior runs hit `stale_run_reaped`.
   - Split lightweight `filters.status: "in_progress"` tracking polls from heavy date-window order syncs so active packages refresh every few hours without starving or tripping rate limits.
   - Update `apps/web/src/server/domains/shop/policy/shipments.ts` and intake to persist `fulfillment.expectations` (estimated delivery timestamps/windows) on `Shipment` and populate `ShipmentItem` from `fulfillment.events[].line_items`.
4. **Cross-source order-ID bridging & derived `effectiveDeliveryStatus`**
   - Index `shopifyOrderId`, printed `orderId`, and `orderStatusToken` together via `EntityExternalId` on `Purchase` so emails citing Shopify internal IDs (Made In `19136727908431`) or printed order IDs (Misen `#1759198`) converge onto the existing `Purchase` and its `Shipment`s.
   - Add computed/projected `effectiveDeliveryStatus` on `ShopOrder` and `Purchase` (preserving raw `ShopOrder.deliveryStatus`), derived from linked `Shipment` statuses (`delivered`, `delivered_partially`, `out_for_delivery`, `in_transit`, `delayed`, `exception`, `pending`).
   - Add `stale` / `archived` lifecycle projection for shipments with no scan >30 days past creation or ETA, excluding them from Active shipment views.
5. **Recover transient failures & drain stuck rows**
   - When a `mail_import` run fails with `agent_transient`, automatically release and re-enqueue its claimed emails with bounded retry backoff instead of leaving them `unsettled`.
   - Drain the 190 `unrelated`+`pending` emails to `completed` and fix the state transition that left them `pending`.
6. **Live backfill script / maintenance action (post-deploy)**
   - Re-run carrier recognition across all Shipments (fixing `SHIP-2PZ4W` GOFO, `SHIP-8THRT` Amazon Shipping, and the 974 missing-carrier rows).
   - Re-queue last 30d unsettled/proof-failed emails (specifically verifying Misen, Target, Made In, and Amazon `EML-BJG4F` converge cleanly).

---

#### Part 1B — Deterministic Fast-Path, Public Link Unwrapping & Tracking Page Scraping

1. **Deterministic Schema.org JSON-LD & carrier-email fast-path at ingest**
   - Extract `<script type="application/ld+json">` and microdata (`ParcelDelivery`, `Order`, `Invoice`) at email normalization (`apps/web/src/server/domains/purchase-import/repo/gmail/normalize.ts`) and retain structured signals on the `Email`.
   - Add deterministic parsers for carrier-direct feeds (**USPS Informed Delivery**, **UPS My Choice**, **FedEx Delivery Manager**, **DHL On Demand**) plus exact tracking-number retailer status emails.
   - When an email deterministically matches an existing `Shipment` or `ShopOrder` (via JSON-LD, carrier parser, or exact tracking number) and carries no new purchase line items, write the `ShipmentObservation` and settle the `Email` directly without launching a Pi run.
2. **Safe ESP click-wrapper unwrapping at ingest**
   - Add an SSRF-safe redirect unwrapper (`apps/web/src/server/domains/shipment/service/tracking-link-resolver.ts`) invoked on links whose anchor text matches tracking cues (`Track`, `Shipment`, `Order`, `Delivery`, `Package`) for known ESP wrappers (`klclick`, `klclick1`, `click.oe.target.com`, `sendgrid`, `trk.*`, `sparkpost`, `postmark`).
   - Follow `3xx` redirects only (`redirect: "manual"`, max 5 hops, no cookies, strict domain/path safety blocklist rejecting unsubscribe/cancel/edit/login/review paths). Persist unwrapped public URLs + extracted tracking query params onto the `Email` and linked `Shipment`/`Purchase`.
3. **Public tracking-page scraper & decaying re-poll scheduler**
   - Persist unwrapped tracking URLs for allowlisted portals (**Shopify `/orders/<token>`, Narvar, Malomo, Wonderment, AfterShip, Route, Cirro/GOFO, Swiship, OnTrac, UniUni**) on a lightweight `ShipmentTrackingLink` table (or `Shipment` / `Purchase` tracking-source column) with `nextCheckAt`, `attemptCount`, `expiresAt` (+14d), and `lastOutcome`.
   - Fetch via `fetchPageMarkdownWithBrowserFallback` (direct HTTP first, Cloudflare Browser Run fallback only when blocked/JS shell).
   - Parse with deterministic portal extractors first (Shopify order JSON/state, Narvar/AfterShip/Malomo/Cirro/Swiship/OnTrac/UniUni patterns, tracking regexes); if valid Markdown yields no deterministic match, run a single fast-tier structured LLM extractor.
   - Write results through `evidence-intake.ts` as `ShipmentEvidenceSource` `kind: "tracking_page"` (updating tracking number, carrier, status, ETA, and `ShipmentItem`s).
   - Schedule re-checks on a decaying cadence (`6h -> 12h -> 24h`, stopping immediately on `delivered`, permanent 404/auth wall, or 14-day cap; respecting quiet hours `23:00–07:00 America/Los_Angeles`).
4. **Noise pruning, Pi dismissal authority, sibling context, & post-purchase lifecycle**
   - Update `apps/web/src/server/ai/policy/prompts/mail.ts` and `mail-relevance-rules.ts`:
     - Remove `"Requests to review your purchased or returned product are related"`.
     - Exclude redundant echo senders (Monarch expense alerts, Google OAuth sharing notices, account-deletion alerts, credit card statement-ready notices, zero-detail post-purchase thank-you fluff).
   - Add a `dismissed_non_actionable` disposition to `purchase_import.mail_resolve` so the Pi agent can settle confirmed false positives out of `unsettled` while preserving audit history and allowing undo.
   - Enrich Pi claimed-work context with sibling emails (same vendor/thread within 14d), matching `ShopOrder`s, and matching `Shipment`s.
   - Add event-driven late-arrival wakeups: creating/updating a `Purchase`, `ShopOrder`, `Shipment`, or `EntityExternalId` re-queues matching `unsettled` emails for that vendor/order window.
   - Support adjacent post-purchase events cleanly:
     - **Delay notices** (e.g. Misen `EML-BFFKG`): record `delayed` event/flag and updated ETA on linked `Shipment`/`Purchase`.
     - **Return-label shipments**: create/link `Shipment` with `purpose: "return"` linked to the original `Purchase`.
     - **Refund / cancellation notices**: link to `Purchase` reconciliation and surface expected-refund / cancellation state without double-booking spend.

---

---

### PR 2 — Universal Operator Inspector Ethos & Delivery UX (Waves 3 + 4, Web + Apple)

Ships the generic `<entity>.operator` framework, deep pipeline inspectors across all automated entities, ethos doc + contract test, push notifications, Apple Delivery Live Activity updates, and one-tap Inventory handoff in **one Web + Apple PR** with one Apple CI run and one TestFlight trigger.

#### Part 2A — Universal Operator Inspector (Cubby Ethos Everywhere)

1. **Generic `<entity>.operator` contract on `EntityReport`**
   - Extend `packages/schemas/src/entity-report.ts` and `packages/schemas/src/entity-report-slots.ts`:
     - Add a standard `operator` slot convention (`<entity>.operator`) supported by every entity.
     - Add an `operatorHeader` / `actionBar` metadata extension on `EntityReportOut` carrying:
       - `health`: `"ok" | "warning" | "error" | "stalled"` (drives auto-expand!).
       - `summary`: crisp 1-line status (e.g. `"Stalled at quote proof check · 2 attempts · 142ms"`).
       - `diagnostics`: optional Sentry link, Cloudflare Ray/observability link, last `Run` pill, and real timing durations.
       - `actions`: declarative server-authorized actions (`id`, `label`, `tone`, `confirm?`, `command` via existing `workflowCommandRequest` or entity action endpoint).
   - Provide a generic baseline builder (`apps/web/src/server/generic/entity-report/repo/operator-baseline.ts`) that automatically renders for **every entity**:
     - Provenance summary & `"Why this value"` field coverage,
     - External IDs & cross-entity convergence pills (`<EntityRefLink />`),
     - Recent `Run`s & `AuditLog` mutations with real timings and error/Sentry links,
     - Active `DataQuality` gaps/exceptions and `NeedsYouQuestion` holds,
     - Baseline actions (`Re-evaluate quality`, `Copy shortcode / debug snapshot`).
2. **Full deep pipeline inspectors across ALL automated entities**
   - **`email.operator`:** Ingestion stage timeline (`fetched -> jsonld/unwrapped -> classified -> fast_path/pi -> settled`), extracted JSON-LD, unwrapped tracking links, tracking keys, classification proof/quote status, exact skip/refusal warning, linked `Purchase`/`Shipment`/`ShopOrder` pills, actions (`Reprocess email`, `Reclassify`, `Unwrap & fetch tracking links`, `Dismiss non-actionable`).
   - **`shipment.operator`:** Tracking source timeline (`email`, `shop_order`, `tracking_page`), carrier recognition trace (`raw carrier -> matched Vendor`), public tracking URLs + re-poll schedule (`nextCheckAt`, last scrape outcome/ms), `ShipmentItem` mapping, `Purchase`/`ShopOrder` convergence, actions (`Fetch tracking link now`, `Re-run carrier recognition`, `Mark delivered`, `Archive stale`).
   - **`shopOrder.operator`:** Raw `deliveryStatus` vs derived `effectiveDeliveryStatus`, last sync `Run` + rate-limit state, `orderAliases`, fulfillment `expectations` & `line_items` mapping, actions (`Re-link to Purchase/Emails`, `Sync Shop now`).
   - **`purchase.operator`:** Multi-source observation authority ranking (`Gmail` vs `ShopOrder` vs `Export`), money conservation & `FinancialTransaction` settlement proof, linked `Email`/`Shipment`/`ShopOrder` convergence, actions (`Reconcile purchase`, `Re-link emails/shipments`).
   - **`financialTransaction.operator` & `sourceTransactionRecord.operator`:** Provider claim identity, account-mapping trace, transfer-pair & settlement matching candidates, actions (`Re-run bank reconciliation`, `Re-match settlement`).
   - **`product.operator`:** Enrichment & USDA FoodData Central matching trace, GTIN/external-ID issuer provenance, image verification status, actions (`Verify images`, `Fetch product page`, `Re-run enrichment`).
   - **`image.operator`:** R2 integrity/EXIF/dimensions, vision/label/photo-inventory run stages, entity attachments, actions (`Verify R2 file`, `Re-run vision analysis`).
   - **`recipe.operator`:** Source import/parse trace, ingredient resolution & nutrition/costing coverage, actions (`Re-compute nutrition & cost`).
   - **`vendor.operator`:** Mail search identity domains, identifier issuer configuration, logo/website enrichment trace, email classification hit/miss ratio, actions (`Refresh vendor mail coverage`, `Fetch logo`).
3. **Shared Web + Apple UI chrome**
   - **Web (`apps/web/src/entity/entity-detail/operator-section.tsx`):** Render on every entity detail page as a collapsible `"Operator"` disclosure section at the bottom (collapsed when `health === "ok"`, auto-expanded when `warning`/`error`/`stalled`), rendering standard `EntityReport` blocks + action buttons with live loading/result feedback and `<EntityRefLink />` pills.
   - **Apple (`apps/apple/CubbyFeatures/Sources/CubbyRecords/Report/OperatorSectionView.swift`):** Mirror the exact disclosure + auto-expand behavior inside `EntityDetailView.swift` using `ReportSlotView.swift` and `EntityReport` wire types.
4. **Codify the ethos**
   - Document the `"Universal Operator Inspector"` ethos in `docs/adr/` (or `docs/guide/operator-inspector.md`) and `AGENTS.md`: every automated entity must expose `<entity>.operator` with full errors, Sentry/Cloudflare links, real timings, and one-click recovery actions. Add a contract test asserting every declared entity resolves an `operator` report slot without error.

---

#### Part 2B — Delivery Notifications, Live Activity & Inventory Handoff

1. **Push notifications & Delivery Live Activity updates**
   - Hook `ShipmentObservation` state transitions (`out_for_delivery`, `delivered`, `delayed`, `exception`) into `apps/web/src/server/generic/push/repo/delivery.ts` (idempotent per `(shipmentId, milestoneKind)` so duplicate email + Shop + tracking-page observations never double-notify).
   - Push live updates to `DeliveryLiveActivityWidget.swift` (`DeliveryActivityAttributes.swift`) with carrier, ETA window (from `fulfillment.expectations` / carrier email / tracking page), milestone progress, and item summary from `ShipmentItem`.
2. **One-tap "Receive into Inventory" CTA**
   - When a `Shipment` reaches `delivered` and links to stock-tracked `Product`s (via `ShipmentItem` or `Purchase` lines), attach a deep-link action on the push notification, Shipment detail, and Incoming Packages hub opening a pre-filled Receive-into-Inventory sheet (never mutating inventory silently).
3. **Incoming Packages hub polish**
   - Surface unified `effectiveDeliveryStatus`, ETA windows, split-box item thumbnails (`ShipmentItem`), delayed badges, and stale-archive filtering consistently across web and Apple.

---

## 4. Verification & Done Criteria

- **Code checks (every wave):** `pnpm generate` (after schema/contract changes), `pnpm exec oxlint .`, `pnpm --dir apps/web run typecheck:app`, `pnpm exec oxfmt --check <files>`, targeted `vitest` (`unit`, `ui`, `mcp-contract`, plus synthetic predecessor migration tests for any schema migration), and `pnpm apple check lint` for Apple edits.
- **Live production proof (after merge + deploy):**
  - Confirm `shop_sync` runs cleanly without `localDeferralCount` deadlocks or stale reaping.
  - Confirm all 4 reference cases in production Neon Postgres & UI: Misen (`EML-EK5SM` / `PUR-3DNJJ` / `SHIP-2PZ4W` GOFO + Box 2 UPS), Target (`EML-F28XA` / `SHIP-3X3QW` delivered / `SHO-92MWY` `effectiveDeliveryStatus = delivered`), Made In (`EML-EB584` / `SHIP-8THRT` Amazon Shipping delivered / `SHO-BTHPG` & `PUR-SM9ZT` delivered), and Amazon (`EML-BJG4F` recovered & delivered).
  - Verify `mail_import` skip rate drops sharply, proof-verification failures drop to ~0, and `missing_carrier` backfill resolves recognizable carriers.
  - Verify `<entity>.operator` renders cleanly across web and Apple (collapsed on healthy records, auto-expanded on warned/stalled records), trigger Apple TestFlight workflow on `main` after Apple merges, and check Sentry + Cloudflare telemetry for zero regressions.
