# Parcel Tracking & Unified `ExternalAccountDurableObject` Plan

Consolidated execution plan for replacing `ShopAccountDurableObject` with a unified per-`(provider, ledgerPartyId)` `ExternalAccountDurableObject`, adding **Parcel (`parcelapp.net`)** as Cubby's first `TrackingProvider`, wiring both Parcel API and Shop MCP calls into `/system/fetches`, and delivering full 4-surface observability parity with Shop across Web and Apple.

**Companion research:** [`docs/research/package-tracking-apis.md`](../research/package-tracking-apis.md) (primary-source carrier/aggregator research + live April 2026 USPS MID verification).  
**Synthetic-data rule:** All fixtures, tests, and docs use synthetic tracking numbers and order IDs only (never real household records).

---

## 1. Locked Architectural Decisions

1. **Unified `ExternalAccountDurableObject` (replaces `ShopAccountDurableObject` in place):**
   - Keyed by `${provider}:${ledgerPartyId}` (e.g., `shop:<partyId>`, `parcel:<partyId>`, future `easypost:<partyId>`), placed with `locationHint: "wnam"`.
   - Retires `ShopAccountDurableObject` via `state: "deleted"` tombstone in [`apps/web/cloudflare.config.ts`](../../apps/web/cloudflare.config.ts) (**zero net new Durable Object classes**, honoring [ADR 0036](../adr/0036-direct-domain-reconciliation-and-machinery-retirement.md)). Accepts one-time Shop OAuth re-login on deploy.
   - Inside one atomic SQLite transaction per account, holds:
     - `account_state` (provider, connection status, provider-specific credentials JSON — Shop OAuth tokens/device-login or Parcel API key — plus `isHouseholdDefault`, cached `recentDeliveryCount`, `capReachedAtMs`, `accountLabel`).
     - `rate_gate` (shared `ProviderGateState`: `open | rate_limited | funding | disconnected`, backoff `streak`, `blockedUntilMs`, `upstream429Count`, `lastErrorDetail`, `clearRateLimit`).
     - `quota_bucket` (generic rolling/windowed rate-limit table: e.g., `parcel:read` = **18/hour** rolling window, `parcel:add` = **15/day** UTC window **counting failures**, and Shop local pacing windows).
     - `kv_buffer` (Shop prefetched MCP pages; Parcel burst-alarm deadline & last snapshot digest).
   - Implements a DO `alarm()` for **Parcel 15-minute daytime burst polling** (`07:00–23:00 America/Los_Angeles`) only while at least one active shipment is `out_for_delivery` or expected today.
2. **Account Ownership & Shared Household Routing:**
   - Per-member `ExternalAccountDO` connections (mirroring `ShopConnection` in Account Settings).
   - One Parcel connection is flagged `isHouseholdDefault = true`, so a single connected member handles auto-registration for all household USPS/UPS/FedEx/DHL/GOFO/CIRRO/UniUni/SpeedX/OnTrac shipments + their own Amazon (`amzlus`) deliveries today. If a second member connects their own Parcel key later, Cubby pull-syncs _both_ accounts (merging both Amazon accounts) and routes auto-registrations to the purchaser's account with fallback to `isHouseholdDefault`.
3. **Unified Outbound HTTP Telemetry (`/system/fetches`):**
   - Extend `webFetchCaller` in [`packages/schemas/src/web-fetch.ts`](../../packages/schemas/src/web-fetch.ts) with `"tracking_api"` (Parcel / future tracking APIs) and `"shop_mcp"` (Shop MCP calls).
   - Raise `RETENTION_ROWS` in [`apps/web/src/server/generic/web-fetch/web-fetch-egress-durable-object.ts`](../../apps/web/src/server/generic/web-fetch/web-fetch-egress-durable-object.ts) from `1_000` to **`5_000`** so Shop MCP sync pages never evict `tracking_page`, `recipe_import`, `product_enrichment`, or `tracking_api` traces.
   - Redact `api-key` and `Authorization` headers before calling `recordAttempt(...)`.
4. **Polling Cadence & Quiet Hours:**
   - Add `"parcel-sync"` to `HOURLY_JOBS` in [`apps/web/src/server/machinery/cron-gate/durable-object-impl.ts`](../../apps/web/src/server/machinery/cron-gate/durable-object-impl.ts) and [`apps/web/src/server/machinery/schedule-descriptors.ts`](../../apps/web/src/server/machinery/schedule-descriptors.ts), obeying ADR 0030/0036 quiet hours (`23:00–07:00 America/Los_Angeles`, keeping Neon asleep overnight).
   - When a sync observes any non-delivered shipment with `out_for_delivery` or expected delivery date `<= today`, arm `ExternalAccountDO`'s 15-minute burst alarm (auto-pausing at `23:00 PT` and disarming immediately once no burst-eligible shipments remain).
5. **Auto-Registration, Shop Overlap & Parcel Cap Guardrails:**
   - Auto-register active non-Amazon shipments (undelivered, last event `<= 14d`, recognized Parcel `carrier_code`) **even when Shop is also tracking them** — at ~20–45 parcels/month (~1–2/day), this gives full scan-by-scan histories and protects against Shop's 24h+ 429 lockouts without approaching Parcel's 100/carrier/mo or 15/day add caps.
   - Always pass `send_push_confirmation: false` on `POST /external/add-delivery/`.
   - **Never call `add-delivery` for `amzlus`** (verified live to return `HTTP 400`, which burns daily quota). Never retry any `HTTP 400` format/carrier rejection; mark `ShipmentTrackingRegistration.status = "rejected"` with `lastError`.
   - **200-delivery cap guardrails:** Because `GET /external/deliveries/?filter_mode=recent` is a lower bound on Parcel's 200 total stored deliveries, warn in Settings & `/system/sources` when `recentDeliveryCount >= 160` **and** detect cap-exceeded `error_message` responses on `add-delivery` to pause auto-add (`status = "paused_cap"`) and surface a clear `"Clear completed deliveries in Parcel (web.parcelapp.net)"` banner.
6. **Existing Pipeline Demotion:**
   - Demote [`tracking-page-scraper.ts`](../../apps/web/src/domains/shipment/server/service/tracking-page-scraper.ts) to **fallback-only**: skip periodic portal scraping whenever the linked `Shipment` has an active Parcel registration (`registered` or `synced_from_provider`), continuing to scrape only for unsupported carriers or ESP tracking links that have not yet revealed a tracking number.
   - Keep Shop MCP active for order/item/price/tracking discovery and keep deterministic Gmail parsers (USPS Informed Delivery, UPS My Choice, FedEx Delivery Manager, Schema.org JSON-LD) running alongside Parcel.
7. **Evidence Normalization, Unmatched Deliveries & Notifications:**
   - Add `kind: "carrier_api"` to `shipmentEvidenceSource` in [`packages/schemas/src/shipment-evidence.ts`](../../packages/schemas/src/shipment-evidence.ts).
   - Parse all 4 live-verified Parcel `events[].date` formats (FedEx `"December 9, 2026 11:51"`, UPS/OnTrac ISO local `YYYY-MM-DD HH:mm` / `YYYY-MM-DD HH:mm:ss`, USPS `"December 8, 2026 11:13 AM"`, and Amazon yearless `"Tuesday, December 8 5:06 PM"` / date-only `"Sunday, December 6 "`). For Amazon yearless dates, resolve the exact year using **weekday + month + day** constrained to `<= capturedAt + 2d` so Dec → Jan rollovers are exact.
   - **`status_code: 0` with empty `events: []`:** Do **not** blindly emit a `delivered` observation when `events[]` is empty (guards against manually completed placeholders); instead record a warning surfaced in `shipment.operator`.
   - **Unmatched Parcel deliveries:** Auto-create standalone `Shipment`s via `recordShipmentEvidence` (mirroring Shop `standaloneShipments`). For `amzlus`, index `(tracking_number === amazonOrderId, extra_information === amazonShipmentId)` as `sourceShipmentKey` + `EntityExternalId` so Gmail receipts converge 1:1 with [`carrier-recognition.ts`](../../apps/web/src/domains/shipment/server/repo/carrier-recognition.ts) `vendorPackageLink`.
   - Trigger Cubby's existing `out_for_delivery` / `delivered` push notifications and Apple Delivery Live Activity updates on Parcel-sourced transitions.

---

## 2. System Topology

```mermaid
flowchart LR
  subgraph Triggers["Scheduling & Actions"]
    Cron["Hourly Daytime Cron<br/>CronGateDO (07:00-23:00 PT)"]
    Burst["ExternalAccountDO Alarm<br/>15m burst (OFD / due today)"]
    UI["Settings / Operator Actions<br/>(Sync now, Register, Clear gate)"]
  end

  subgraph DO["Durable Objects (SQLite, wnam)"]
    Ext["ExternalAccountDO<br/>key: provider:ledgerPartyId<br/>• credentials + default flag<br/>• ProviderGateState (429 backoff)<br/>• rolling quota_bucket (18/hr, 15/d)<br/>• kv_buffer (Shop prefetch / burst)"]
    Egress["WebFetchEgressDO<br/>• 5,000-row HTTP trace ledger<br/>• callers: tracking_api, shop_mcp"]
  end

  subgraph Providers["External APIs (fetched in Worker)"]
    Parcel["api.parcel.app<br/>GET /external/deliveries/<br/>POST /external/add-delivery/"]
    Shop["mcp.shop.com<br/>Shop MCP OAuth + Orders"]
  end

  subgraph Domain["Cubby Core & Neon Postgres"]
    Ev["recordShipmentEvidence()<br/>kind: 'carrier_api'"]
    PG[("Neon Postgres<br/>Shipment + Observation<br/>+ ShipmentTrackingRegistration<br/>+ ParcelSyncReceipt")]
    Push["Push + Apple Live Activity"]
  end

  subgraph Surfaces["4-Surface UI Parity"]
    S1["Account Settings<br/>ParcelConnection + ShopConnection"]
    S2["/system/sources<br/>ProviderGatesPanel + ParcelSyncPanel"]
    S3["/system/fetches<br/>tracking_api + shop_mcp traces"]
    S4["shipment.operator<br/>(Web + Apple EntityReport)"]
  end

  Cron & Burst & UI --> Ext
  Ext -- "atomic quota + gate check" --> Parcel & Shop
  Parcel & Shop -. "recordAttempt (redacted)" .-> Egress
  Parcel --> Ev --> PG --> Push
  Ext & PG --> S1 & S2 & S4
  Egress --> S3
```

---

## 3. Detailed Implementation Plan (One Consolidated Breaking-In-Place PR)

### Wave 1 — Unified `ExternalAccountDurableObject` & Shop Migration

1. **Create `apps/web/src/server/generic/external-account/`:**
   - `sql-schema.ts` + Drizzle SQLite migration:
     - `account_state` (`id = 1`, `provider`, `connected`, `credentials_json`, `account_label`, `is_household_default`, `meta_json`, `updated_at_ms`)
     - `rate_gate` (`id = 1`, `status`, `streak`, `blocked_until_ms`, `upstream_429_count`, `last_error_detail`, `updated_at_ms`)
     - `quota_bucket` (`bucket_key TEXT PRIMARY KEY`, `window_ms INTEGER`, `limit_count INTEGER`, `timestamps_json TEXT`, `updated_at_ms INTEGER`) — exact sliding-window timestamps for small caps (18/hr, 15/day), pruned atomically on each check!
     - `kv_buffer` (`key TEXT PRIMARY KEY`, `value_json TEXT`, `updated_at_ms INTEGER`)
   - `rpc.ts`: Generic RPC methods (`getAccountState`, `setCredentials`, `disconnect`, `gateState`, `reportGateOutcome`, `clearRateLimit`, `reserveQuota`, `getQuotaStatus`, `getKv`, `setKv`, `deleteKv`, `scheduleBurstAlarm`, `clearBurstAlarm`) plus Shop domain helpers migrated cleanly onto `kv_buffer` + `credentials_json`.
   - `durable-object.ts`: `ExternalAccountDurableObject extends SqlDurableObject` with `alarm()` dispatching `parcel_burst_sync` onto `BACKGROUND_QUEUE` (skipping quiet hours `23:00–07:00 PT`).
   - `client.ts`: Typed stub lookup `externalAccountStub(env, provider, ledgerPartyId)` with `locationHint: "wnam"`.
2. **Migrate Shop onto `ExternalAccountDurableObject`:**
   - Update [`apps/web/cloudflare.config.ts`](../../apps/web/cloudflare.config.ts): bind `EXTERNAL_ACCOUNT` (`ExternalAccountDurableObject`, SQLite), mark `ShopAccountDurableObject` with `state: "deleted"`, remove `SHOP_ACCOUNT` binding.
   - Update [`apps/web/src/server/worker/cf-server.ts`](../../apps/web/src/server/worker/cf-server.ts), `worker-bindings.ts`, `cf-env.ts`, `durable-sql-rpc.ts`, and `apps/web/src/domains/shop/server/` (`account-store.ts`, `member-account.ts`, `shop.server.ts`, `sync.ts`) to use `EXTERNAL_ACCOUNT` keyed `shop:${ledgerPartyId}`.
   - Update Shop worker tests (`durable-object.workers.test.ts` → `external-account-durable-object.workers.test.ts`) to cover both Shop OAuth/429 and Parcel quota/burst-alarm behavior.
3. **Extend `WebFetchEgressDurableObject` (`/system/fetches`):**
   - [`packages/schemas/src/web-fetch.ts`](../../packages/schemas/src/web-fetch.ts): add `"tracking_api"` and `"shop_mcp"` to `webFetchCaller`.
   - [`apps/web/src/server/generic/web-fetch/web-fetch-egress-durable-object.ts`](../../apps/web/src/server/generic/web-fetch/web-fetch-egress-durable-object.ts): raise `RETENTION_ROWS` to `5_000`.
   - Wire redacted `recordAttempt` calls in Shop's `mcp-client.ts` (`caller: "shop_mcp"`) and the new Parcel client (`caller: "tracking_api"`).

---

### Wave 2 — Schema, Neon Tables & `TrackingProvider` / Parcel Adapter

1. **Shared Schemas (`packages/schemas/`):**
   - [`packages/schemas/src/shipment-evidence.ts`](../../packages/schemas/src/shipment-evidence.ts): add `carrierApiSource` (`kind: "carrier_api"`, `provider`, `externalAccountKey`, `carrierCode`, `trackingNumber`, `capturedAt`, `content`) to `shipmentEvidenceSource`.
   - New `packages/schemas/src/parcel.ts` (or `tracking-provider.ts`): schemas for `ParcelStatusOut`, `ParcelConnectInput`, `ParcelSyncSummary`, `ParcelQuotaStatus`, `ParcelSyncReceiptOut`, and `ShipmentTrackingRegistrationSummary`.
   - [`packages/schemas/src/observability.ts`](../../packages/schemas/src/observability.ts): add `parcelTimeline` to `SourcesOverview` (mirroring `shopTimeline`).
2. **Neon Postgres Migration (`apps/web/src/server/db/`):**
   - [`apps/web/src/server/db/tables/shipments.ts`](../../apps/web/src/server/db/tables/shipments.ts): add `shipmentTrackingRegistration` table (`id`, `shipmentId` FK, `provider`, `ledgerPartyId`, `carrierCode`, `trackingNumber`, `status`, `registeredAt`, `lastSyncedAt`, `lastParcelStatusCode`, `emptyDeliveredWarning`, `lastError`, `attemptCount`, `createdAt`, `updatedAt`; unique on `(shipmentId, provider)`).
   - [`apps/web/src/server/db/observability-schema.ts`](../../apps/web/src/server/db/observability-schema.ts): add `parcelSyncReceipt` table (`id`, `ledgerPartyId`, `runId`, `mode`, `deliveriesSeen`, `registeredCount`, `updatedShipments`, `standaloneShipments`, `upstream429Count`, `localDeferralCount`, `capWarning`, `error`, `completedAt`).
   - Generate one consolidated Drizzle migration.
3. **Parcel Provider & Normalization (`apps/web/src/domains/shipment/server/service/parcel/`):**
   - `provider.ts`: Thin `TrackingProvider` interface (`registerShipment`, `pullDeliveries`, `carrierCodeFor`) implemented by `ParcelTrackingProvider`.
   - `repo/parcel-carrier-map.ts` (pure, beside `carrier-recognition.ts`): Pure mapping from Cubby's canonical carrier names/patterns (`carrier-recognition.ts`) → Parcel `carrier_code` (`usps`, `ups`, `upsmi`, `fedex`, `dhl`, `dhlgm`, `gofous`, `cirro`, `uniuni`, `speedx`, `ont`, `laser`, `veho`, `bettert`, `gso`, `pbi`, `aliex`, `swiship`). Explicitly returns `null` for `amzlus` on registration (read-only via pull).
   - `client.ts`: Calls `https://api.parcel.app/external/deliveries/?filter_mode=recent` and `POST https://api.parcel.app/external/add-delivery/` (`send_push_confirmation: false`) after atomically reserving quota + checking `rate_gate` in `ExternalAccountDO`; records redacted attempt in `WebFetchEgressDO`; reports `429`/`401`/cap-exceeded outcomes back to `ExternalAccountDO`.
   - `normalize.ts`:
     - Pure date parser covering all 4 live formats (FedEx, UPS/OnTrac, USPS, Amazon yearless weekday+month+day & date-only) with strict unit tests on synthetic fixtures (including Dec 30 → Jan 2 year rollover!).
     - Maps Parcel `status_code` `0..8` + `events[]` + `date_expected`/`timestamp_expected` into `RecordShipmentEvidenceInput` (`kind: "carrier_api"`).
     - Enforces the `status_code === 0 && events.length === 0` safeguard (flags `emptyDeliveredWarning = true`, does not synthesize a fake delivered scan).
     - For `amzlus`, populates `sourceShipmentKey = amazon:${orderId}:${shipmentId}` and attaches `(orderId, shipmentId)` external IDs so Gmail receipts converge automatically.
4. **Sync Orchestrator, Auto-Registration & Fallback Demotion:**
   - `apps/web/src/domains/shipment/server/operations/parcel-sync.ts`:
     - Pulls `GET /external/deliveries/?filter_mode=recent` for every connected `ExternalAccountDO(parcel:*)`.
     - Matches deliveries against existing `Shipment`s (by normalized tracking number, `extraTrackingNumbers`, or Amazon `(orderId, shipmentId)`), or creates standalone `Shipment`s via `recordShipmentEvidence`.
     - Computes whether any non-delivered shipment is `out_for_delivery` or expected today; arms or disarms the 15-minute daytime burst alarm on `ExternalAccountDO`.
     - Finds active non-Amazon shipments (undelivered, last event `<= 14d`, recognized `carrier_code`, no `ShipmentTrackingRegistration` yet) and registers them under the 15/day `parcel:add` quota via the purchaser's account or `isHouseholdDefault`.
     - Writes `ParcelSyncReceipt` and triggers existing push + Apple Live Activity notifications on `out_for_delivery` / `delivered` transitions.
   - Wire `"parcel-sync"` into `CronGateDO` (`HOURLY_JOBS`), `schedule-descriptors.ts`, and `background-jobs.ts` (plus `"parcel_burst_sync"` and `"parcel_register_shipment"` jobs).
   - Update [`apps/web/src/domains/shipment/server/service/tracking-links.ts`](../../apps/web/src/domains/shipment/server/service/tracking-links.ts): skip periodic tracking-page scraping when the linked `Shipment` already has an active Parcel registration (`registered` or `synced_from_provider`).

---

### Wave 3 — Contracts & Full 4-Surface UI Parity (Web + Apple)

1. **Contracts & Codegen:**
   - New `apps/web/src/domains/shipment/parcel.contract.ts` (`status`, `connect`, `setHouseholdDefault`, `syncNow`, `clearRateLimit`, `disconnect`, `registerShipment`), registered in the operation router.
   - Run `pnpm generate` to update TanStack Query clients, OpenAPI, and Apple generated contracts.
2. **Surface 1 — Account Settings (`apps/web/src/domains/account/ui/parcel-connection.tsx`):**
   - Mirrors [`shop-connection.tsx`](../../apps/web/src/domains/account/ui/shop-connection.tsx) using the shared `SourceSyncStrip`!
   - Paste API key + test & connect (`web.parcelapp.net` link), `Household default` toggle, `Facts` strip (Last sync, Active/Recent count vs 200 cap with warning badge at `>= 160` or `capReached`, hourly read `X/18`, daily add `X/15`), `Sync now`, `Clear rate limit`, `Disconnect`.
3. **Surface 2 — `/system/sources` (`apps/web/src/domains/system/ui/sources/`):**
   - Wire `ExternalAccountDO(parcel:*)` and `ExternalAccountDO(shop:*)` into `ProviderGatesPanel` (`sources-observability.ts` server query + `maintenance.clearProviderGate`).
   - Add `ParcelSyncPanel` right below `ShopSyncTimeline` (connected accounts, upstream 429s, local deferrals, read/add quota meters, 200-cap warning banner, recent `ParcelSyncReceipt` table).
4. **Surface 3 — `/system/fetches` (`apps/web/src/domains/system/ui/pages/fetches-page.tsx`):**
   - Automatically displays `"tracking api"` and `"shop mcp"` in the `CALLER_OPTIONS` filter dropdown via `webFetchCaller.options`, with redacted URLs, HTTP statuses, durations, and `<EntityRefLink />` pills for linked shipments.
5. **Surface 4 — `shipment.operator` ([`report-shipment-operator.ts`](../../apps/web/src/domains/shipment/server/repo/report-shipment-operator.ts)):**
   - Render a `Tracking API` row alongside `trackingLinkRow` (both Web and Apple render it automatically via the shared `EntityReport` contract):
     - Shows provider (`Parcel`), `carrierCode`, status badge (`Registered` / `Synced` / `Rejected` / `Paused: 200 cap` / `Unsupported`), last synced timestamp, warning if `emptyDeliveredWarning` (`status_code=0` with no scans), and auto-expands Operator on any warning/failure.
     - Exposes one-click operator command (`Register in Parcel` / `Sync Parcel now`).

---

## 4. Verification Checklist

1. **Codegen & Static Checks:**
   - `pnpm generate`
   - `pnpm exec vp lint .`
   - `node tools/tsc.ts --noEmit -p apps/web/tsconfig.json`
   - `pnpm exec vp fmt --check <touched files>`
   - `pnpm apple check lint` (if Apple generated contracts/views are touched)
2. **Targeted Tests (Synthetic Data Only):**
   - `ExternalAccountDurableObject` workers tests (`pnpm --dir apps/web exec vp test run --project workers`): Shop OAuth/429 parity, Parcel rolling quota windows (`18/hr`, `15/day` counting failures), 429 backoff + `clearRateLimit`, 15-min daytime burst alarm + quiet-hours suppression.
   - Parcel normalization unit tests (`pnpm --dir apps/web exec vp test run --project unit`): all 4 date formats, Amazon weekday+month+day year inference across Dec 30 → Jan 2, `status_code=0` empty-events safeguard, `amzlus` `(orderId, shipmentId)` convergence, `carrier-map` rejecting `amzlus` on register.
   - Integration test for `recordShipmentEvidence` `kind: "carrier_api"` idempotency and standalone Amazon shipment convergence with Gmail receipts.
3. **Post-Deploy Live Verification:**
   - Re-connect Shop OAuth once in Account Settings (expected due to `ShopAccountDurableObject` tombstone).
   - Connect Parcel API key in Account Settings (`Household default = true`), click `Sync now`, verify:
     - `/system/fetches` shows `tracking_api` and `shop_mcp` traces with zero leaked keys/tokens.
     - `/system/sources` shows both Shop and Parcel in `ProviderGatesPanel` + `ParcelSyncPanel`.
     - Existing Shipments show `Tracking API` rows in `shipment.operator` (Web + Apple).
