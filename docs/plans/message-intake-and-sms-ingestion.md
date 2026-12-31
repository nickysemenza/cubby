# Generic Message Intake, SMS/RCS Ingestion & Toast Receipt Pipeline Plan

Consolidated execution plan for adding a generic, privacy-first **Message Intake** pipeline (`imports.ingestMessage` + `imports.messageIntakeRules`) backed by a single silent iOS Shortcuts automation (`IngestMessageIntent`), shipping two v1 domain handlers (**Shipments** and **Toast Receipts → `Purchase` + `Meal`**), full `/system/sources` + `/system/fetches` + `<entity>.operator` observability, and a `"Test a message"` dry-run/live harness.

**Cross-checked against codebase:** Reviewed by `claudeAgent/claude-fable-5-2` against live repo files; all 12 codebase-alignment catches (Toast `settleOrderEvidence` booking, `orderLocator`, exact cent conservation, `Meal`/`Vendor`/`EntityLink` schema constraints, all 5 `sms_message` touchpoints, `nativeModels` typed Swift codegen, `pendingContent`/`userId` queue storage, `AppShortcutsProvider` 10-slot limit, and sender/OTP/offline-queue hardening) are incorporated below.

**Execution constraint:** Delegate mechanical implementation work to `model:claudeAgent/claude-opus-5-5` once approved. Follow `AGENTS.md` checks (`pnpm generate`, `pnpm check`, targeted `pnpm --dir apps/web exec vitest run --project <unit|ui|mcp-contract>`, and `pnpm apple check lint` + Swift tests) using **synthetic fixtures only** (never real household records, tracking numbers, URLs, or merchant names).

---

## 1. Locked Architectural Decisions

1. **Generic Intake Seam (Not Shipment-Specific):**
   - Add operations on [`apps/web/src/domains/purchase-import/imports.contract.ts`](../../apps/web/src/domains/purchase-import/imports.contract.ts) with **typed schemas** (do **not** set `nativeModels: "json"` so `pnpm generate` emits typed Swift wire models instead of `JSONValue`):
     - `imports.ingestMessage` (`exposure: "capability"`, invalidates `["shipment", "purchase", "meal", "vendor"]`) — accepts `{ channel: "sms", sender, content, receivedAt, hint?: "auto" | "shipment" | "receipt", dryRun?: boolean }`.
     - `imports.messageIntakeRules` (`exposure: "view"`) — returns versioned server-managed positive cue patterns cached on-device by the Apple app so adding future message domains requires zero iOS release or Shortcut edits.
     - `imports.retryMessageIntake` (`exposure: "view"`) — re-enqueues a failed receipt from `/system/sources`.
   - Route messages through direct domain handlers (ADR 0036 style — no generic reactive kernel and no heavy first-class `Message` entity table).
2. **One iOS Shortcuts Automation + Strict On-Device Privacy Boundary:**
   - One Personal Automation on each household member's iPhone: **Message → Sender: empty, Message Contains: `" "` (single space) → Run Immediately** → Cubby's silent `.background` **`IngestMessageIntent`** (`Send Message to Cubby`, no `requestConfirmation`, returns `ReturnsValue<String>` with **no `ProvidesDialog`** so iOS never pops a notification banner on every text).
   - **Do NOT register in `CubbyShortcuts` (`AppShortcutsProvider`)** — Cubby already uses 9 of Apple's 10 `AppShortcut` slots, and any `AppIntent` is automatically available in Shortcuts automations without consuming a slot.
   - **Non-overridable on-device safety guard in Swift (`CubbyKit`)** runs _before_ any network call:
     1. **Hard OTP/2FA deny-list:** Immediately drops authentication/verification codes (`verification code`, `authentication code`, `security code`, `one-time passcode`, `SafeKey`, `2FA`, etc.) while **not** blocking delivery locker/pickup codes (`locker code`, `pickup code`, `access code`). 2FA codes never leave the iPhone or touch Cubby logs.
     2. **Default-deny sender gate:** Shortcuts may pass a contact's display name rather than a raw phone number, so treat **only** explicit automated handles (shortcodes `<= 8` digits/alphanumeric with no spaces, `@rbm.goog`, `urn:biz:`) as automated senders. All other senders (including `+1…` numbers and contact display names) are dropped on-device _unless_ the body contains a high-confidence structured cue (recognized carrier tracking number, `toasttab.com/receipts/`, or explicit carrier prefix like `UPS:` / `FedEx:` / `USPS`).
     3. **Server-synced positive cue gate:** Checks cached `MessageIntakeRules` (with baked-in defaults for UPS, FedEx, USPS, Amazon, Home Depot, Walmart, OnTrac, GOFO, UniUni, SpeedX, DHL, Veho, and `toasttab.com/receipts/`). Non-matching texts exit locally in `<1ms` with zero network call.
   - **Offline & locked-screen resilience:**
     - `IngestMessageIntent` stamps `receivedAt` once at initial trigger and persists it alongside the filtered payload in a bounded `PendingMessageIntakeStore` in `CubbyKit` (max 50 items, 7d TTL, `URLFileProtection.completeUntilFirstUserAuthentication`, `isExcludedFromBackup = true`).
     - Enqueues on transient network errors **and** Keychain-unavailable errors; never retries permanent HTTP `400`/`401` failures forever. `AppModel` flushes queued items on next app wake / network recovery.
3. **Hybrid Sync-Fast / Async-Queue Execution:**
   - **Idempotency key:** SHA-256 of `(userId, normalizedSender, householdLocalDay, normalizedContent)` — keyed by **calendar day** (not minute!) so retries or offline flushes crossing a minute boundary never duplicate.
   - **Inline (<500ms):** Idempotency check → server-side OTP guard → deterministic Shipment parser. Deterministic hits write `recordShipmentEvidence` inline (using `buildActorContext(userId, "system")` / stripped `runId` so MCP/test/queue callers are never refused by `evidence-intake.ts`'s `actor.runId` check), rely on `processShipmentPacket`'s existing push + Live Activity triggers (no duplicate push code!), enqueue post-commit `parcel_register_shipment` with the resolved Shipment UUID, and return `<500ms`.
   - **Cloudflare Queue (`message_intake_process`):** Stores the SMS text in `messageIntakeReceipt.pendingContent` (cleared immediately on completion!) and sends **only `{ receiptId }`** over the queue (never putting raw message text into queue payloads). Runs immediately 24/7 (event-triggered, outside cron quiet hours) for:
     - **Toast receipt fetch & import** (`caller: "receipt_page"` in `/system/fetches`).
     - **Fast-tier LLM Shipment fallback** (`runStructuredFeature`, gated behind a cheap server-side delivery/order pre-check, with **strict verbatim verification** that any extracted tracking number, order ID, or URL appears literally in the SMS).
4. **Shipment Handler Rules (`sms_message`, all 5 codebase touchpoints):**
   - Add `smsMessageSource` (`kind: "sms_message"`, `externalKey`, `sender`, `sentAt`, `capturedAt`, `content`) to [`packages/schemas/src/shipment-evidence.ts`](../../packages/schemas/src/shipment-evidence.ts) (preserving historical `sms_export` captures and checksums unchanged!).
   - Wire `sms_message` explicitly across every `sms_export` special case:
     1. [`packages/schemas/src/shipment-evidence.ts`](../../packages/schemas/src/shipment-evidence.ts) (`America/Los_Angeles` superRefine checks at lines 255 & 288).
     2. [`apps/web/src/domains/shipment/server/repo/evidence-intake.ts`](../../apps/web/src/domains/shipment/server/repo/evidence-intake.ts) (`retainSourceCapture`: `sms_message:${actor.userId}:${source.externalKey}` sourceKey, checksum over `(sender, sentAt, content)`, `notificationDate` derived from `sentAt`; plus `purpose` default `"incoming"` at line 1929).
     3. [`apps/web/src/domains/shipment/server/repo/shipment-identity-sql.ts`](../../apps/web/src/domains/shipment/server/repo/shipment-identity-sql.ts) (`shipmentEventDaySql` SQL expression).
     4. [`apps/web/src/domains/shipment/server/repo/timeline.ts`](../../apps/web/src/domains/shipment/server/repo/timeline.ts) (`publicTimelineSource` — must not fall through to `fileName`!).
     5. [`apps/web/src/domains/shipment/server/repo/report-shipment.ts`](../../apps/web/src/domains/shipment/server/repo/report-shipment.ts) & [`report-shipment-operator.ts`](../../apps/web/src/domains/shipment/server/repo/report-shipment-operator.ts) (`"SMS message"` label + message intake receipt block).
   - **Tracking numbers & links:** Reuses [`carrier-recognition.ts`](../../apps/web/src/domains/shipment/server/repo/carrier-recognition.ts) and extracts digits from embedded carrier links (`fedex.com/t/<digits>`, etc.). Emits extracted digits directly in `trackingNumber` / observation text (not link-only `carrierClaims`, since non-email captures pass `links: []` in `carrier-evidence.ts`).
   - **Delivery windows:** An observation holds one `time`, so `"tomorrow 10:45 AM - 2:45 PM"` stores the window start (`YYYY-MM-DDTHH:mm` in `America/Los_Angeles`) with `timeBasis: "estimate"` and preserves the full window string verbatim in `rawStatus`.
   - **Trackingless alerts:** Match active non-delivered `Shipment`s by `(carrier, vendor/orderId)`. **Exactly 1 match:** pass `shipmentId` (satisfying `hasPackageIdentity`) and record directly. **0 or 2+ matches:** record `status = "unmatched"` with candidate shortcodes in the intake ledger — never guess and never create phantom trackingless Shipments.
5. **Toast Receipt Handler Rules (`Vendor` → `Purchase` via `settleOrderEvidence` → `Meal`):**
   - Detect `https://(www.)?toasttab.com/receipts/<token>` (strict host allowlist + `validateExternalHttpUrl`).
   - Fetch via `fetchPageMarkdownWithBrowserFallback` (`caller: "receipt_page"` in `/system/fetches`; gateway's `redact.ts` already masks opaque path segments; scrub card/receipt previews where appropriate).
   - Extract restaurant name, street address, order date (date-only `orderedAt`, since Toast receipts omit timezone), local clock time (for `mealType` only), dining option (`dine_in | takeout | delivery`), itemized food/drink lines (`costType: "services"`, no `Product` links), and explicit `tax` / `tip` / `fee` / `discount` (negative) lines via deterministic parser + `runStructuredFeature` fallback.
   - **Exact cent conservation:** Verify `sum(lines) === printedGrandTotal` to the exact cent; if arithmetic fails, mark the intake receipt `failed` with the discrepancy instead of ingesting a `sum_mismatch`.
   - **Vendor resolution:** Call `findOrCreateVendor` ([`vendor.ts`](../../apps/web/src/domains/vendor/server/repo/vendor.ts)) with `kind: "business"`, `spendingProfile: "restaurant"`, address in `notes` (Vendor has no address column), and `statementLabels` seeded with `TST* <Restaurant>` if missing. Map ambiguous-name errors to `unmatched`.
   - **Purchase booking (2-step):**
     1. Call `ingestRetailerCapture` with `source.externalKey = "toast:<token>"`, **`orderId: null`**, **`orderLocator: <token>`** (preventing repeating Toast check numbers like `order 42` from colliding in `sourceOrderKey`!), purchaser = SMS recipient, and `PurchasePaymentEvidence`.
     2. Immediately call `settleOrderEvidence(db, [observation], { actor })` ([`settle-order-evidence.ts`](../../apps/web/src/domains/purchase-money/server/repo/settle-order-evidence.ts)) to book the `SourceOrderObservation` into a `Purchase` (`created_from_order` / `enriched_bank_purchase`) and get `purchaseId`. _(Note: when the `TST*` bank charge arrives later, exact-amount charges within 14 days converge automatically; if a post-receipt paper tip changes the final charge, Cubby's existing reconciliation surfaces the difference cleanly.)_
   - **Meal creation (schema-accurate, idempotent via intake receipt):**
     - Check `messageIntakeReceipt.entityRefsJson` for an existing `meal` ref before creating (no changes needed to `EXTERNAL_ID_KINDS`!).
     - Create `Meal` with `date`, `name: restaurantName`, `mealType` inferred from local clock time (`breakfast | brunch | lunch | snack | dinner | dessert`), `mealKind: "eating_out" | "takeout"` — **no `notes` column** (Meal has none; Purchase lines hold the dishes) and **no automatic `MealFoodEntry` rows** (so shared/multi-person checks never corrupt one member's macros).
     - Record both `purchase` and `meal` shortcodes in `messageIntakeReceipt.entityRefsJson` (no new `EntityLink` DB CHECK migration required in v1!).
6. **Lightweight Intake Receipt Ledger, Operator Parity & Retention:**
   - Add `messageIntakeReceipt` table in [`apps/web/src/server/db/observability-schema.ts`](../../apps/web/src/server/db/observability-schema.ts) (`id`, `externalKey` unique, `userId`, `ledgerPartyId`, `channel`, `sender`, `receivedAt`, `status`, `domain`, `parserStage`, `entityRefsJson`, `summary`, `pendingContent` cleared on completion, `retainedSnippet` populated **only** for `unmatched`/`failed` domain texts and **null** for `ignored`, `error`, `createdAt`, `completedAt`). Register in [`retained-tables.ts`](../../apps/web/src/server/db/retained-tables.ts) and add 30-day pruning in the daily `retention` job.
   - **Operator reporting (`AGENTS.md` invariant):** Bind `messageIntakeReceipt` provenance rows into `shipment.operator`, `purchase.operator`, and `meal.operator` whenever a record was written or updated by message intake.
   - Surface `MessageIntakePanel` + **"Test a message"** sandbox on `/system/sources`.

---

## 2. System Topology

```mermaid
flowchart LR
  subgraph iOS["iPhone (1 Shortcuts Automation)"]
    Auto["Message Automation<br/>Sender: blank · Contains: ' '<br/>Run Immediately"]
    Intent["IngestMessageIntent (.background, silent)<br/>1. Hard-drop OTP/2FA (keep locker codes)<br/>2. Default-deny sender gate<br/>3. Cached MessageIntakeRules<br/>4. PendingMessageIntakeStore (protected, no backup)"]
  end

  subgraph Edge["Cubby Worker (Cloudflare)"]
    API["imports.ingestMessage<br/>• Day-scoped idempotency key<br/>• Server OTP guard<br/>• Deterministic Shipment fast-path"]
    Q["BACKGROUND_QUEUE<br/>message_intake_process ({ receiptId })"]
    FastLLM["runStructuredFeature<br/>(Fast-tier + Verbatim Verify)"]
    Fetch["fetchPageMarkdownWithBrowserFallback<br/>caller: 'receipt_page'"]
    Egress["WebFetchEgressDO<br/>/system/fetches"]
  end

  subgraph Domain["Cubby Core & Neon Postgres"]
    Ship["recordShipmentEvidence (kind: 'sms_message')<br/>→ auto Push/LiveActivity + post-commit Parcel add"]
    Toast["Toast Receipt Pipeline<br/>findOrCreateVendor → ingestRetailerCapture (orderLocator)<br/>→ settleOrderEvidence (Purchase) → Meal"]
    Ledger[("MessageIntakeReceipt<br/>(pendingContent cleared on settle;<br/>30d retention prune)")]
  end

  subgraph UI["Surfaces"]
    Sources["/system/sources<br/>MessageIntakePanel + Test Sandbox"]
    Op["shipment / purchase / meal<br/>.operator slots"]
  end

  Auto --> Intent -- "CubbyClient (Keychain AfterFirstUnlock)" --> API
  API -- "Deterministic hit (<500ms)" --> Ship
  API -- "Toast / LLM fallback" --> Q
  API --> Ledger
  Q --> FastLLM --> Ship
  Q --> Fetch --> Toast
  Fetch -. "redacted trace" .-> Egress
  Q --> Ledger
  Ledger --> Sources & Op
  Ship & Toast --> Op
```

---

## 3. Detailed Implementation Plan (One Consolidated PR)

### Wave 1 — Shared Schemas, Contracts & Neon Migration

1. **Shared Schemas (`packages/schemas/`):**
   - New `packages/schemas/src/message-intake.ts`:
     - `messageIntakeChannel` (`"sms"`), `messageIntakeHint` (`"auto" | "shipment" | "receipt"`), `messageIntakeStatus` (`"queued" | "recorded" | "duplicate" | "unmatched" | "ignored" | "failed"`), `messageIntakeDomain` (`"shipment" | "receipt"`), `messageIntakeParserStage` (`"deterministic" | "llm" | "receipt_fetch"`).
     - `ingestMessageInput`, `ingestMessageOut`, `messageIntakeRulesOut`, `messageIntakeTimeline`, `smsShipmentExtraction`, `toastReceiptExtraction`.
   - [`packages/schemas/src/shipment-evidence.ts`](../../packages/schemas/src/shipment-evidence.ts): add `smsMessageSource` (`kind: "sms_message"`) to `shipmentEvidenceSource`, `shipmentTimelineSource`, and the `America/Los_Angeles` superRefine guards.
   - [`packages/schemas/src/web-fetch.ts`](../../packages/schemas/src/web-fetch.ts): add `"receipt_page"` to `webFetchCaller`.
   - [`packages/schemas/src/observability.ts`](../../packages/schemas/src/observability.ts): add `messageIntakeTimeline` to `SourcesOverview`.
2. **Neon Postgres Migration (`apps/web/src/server/db/`):**
   - [`apps/web/src/server/db/observability-schema.ts`](../../apps/web/src/server/db/observability-schema.ts): add `messageIntakeReceipt` table (`id`, `externalKey` unique, `userId`, `ledgerPartyId`, `channel`, `sender`, `receivedAt`, `status`, `domain`, `parserStage`, `entityRefsJson`, `summary`, `pendingContent`, `retainedSnippet`, `error`, `createdAt`, `completedAt`).
   - [`apps/web/src/server/db/retained-tables.ts`](../../apps/web/src/server/db/retained-tables.ts): register `messageIntakeReceipt`.
   - [`apps/web/src/domains/shipment/server/repo/shipment-identity-sql.ts`](../../apps/web/src/domains/shipment/server/repo/shipment-identity-sql.ts): include `sms_message` alongside `sms_export`.
   - Generate one consolidated Drizzle migration.
3. **Contracts (`apps/web/src/domains/purchase-import/imports.contract.ts`):**
   - Add `ingestMessage` (`exposure: "capability"`), `messageIntakeRules` (`exposure: "view"`), and `retryMessageIntake` (`exposure: "view"`) — **no `nativeModels: "json"`**, so Swift gets typed models via `pnpm generate`. Update `mcp-contract` snapshots.

### Wave 2 — Server Parsers, Domain Handlers, Queue Worker & Operator Bindings

1. **Create `apps/web/src/domains/message-intake/server/`:**
   - `repo/safety-filter.ts`: Pure OTP/2FA deny-list (excluding locker/pickup codes), cheap delivery/order/receipt cue pre-check, and canonical `messageIntakeRules()`.
   - `repo/sms-shipment-parser.ts`: Pure deterministic carrier SMS/RCS parser (`carrier-recognition.ts` + embedded link digits, status wording, explicit dates/times, relative `America/Los_Angeles` delivery windows stored as start-time `estimate` + full window in `rawStatus`, trackingless vendor alerts).
   - `repo/toast-receipt-parser.ts`: `toasttab.com/receipts/<token>` extractor, deterministic receipt Markdown parser, exact cent-conservation validator, and local-time `mealType` / `mealKind` classifier.
   - `service/llm-extractors.ts`: `extractSmsShipmentWithLlm` (verbatim-verified) + `extractToastReceiptWithLlm` via `runStructuredFeature`.
   - `service/shipment-handler.ts`: Calls `recordShipmentEvidence` (`kind: "sms_message"`, fresh `buildActorContext(userId, "system")` without `runId`), passes `shipmentId` for exact 1:1 trackingless matches, returns `unmatched` on 0/2+ matches, and enqueues post-commit `parcel_register_shipment` with the resolved Shipment UUID.
   - `operations/toast-receipt-handler.ts`: Fetches Toast page (`caller: "receipt_page"`), calls `findOrCreateVendor` (`kind: "business"`, `spendingProfile: "restaurant"`, address in `notes`, `TST*` `statementLabels`), verifies exact cent sum, calls `ingestRetailerCapture` (`orderId: null`, `orderLocator: token`, `costType: "services"`, explicit `tax`/`tip`/`fee`/`discount` lines) → `settleOrderEvidence` → creates `Meal` (idempotent via `messageIntakeReceipt.entityRefsJson`, no `notes`, no `MealFoodEntry` rows).
   - `operations/ingest-message.ts` & `operations/process-message-job.ts`: Inline fast-path + `dryRun` mode + queue worker that clears `pendingContent` on settle.
   - `repo/receipt-queries.ts`: Lookup receipts by entity shortcode for `<entity>.operator` inspectors.
2. **Existing Domain & Worker Wiring:**
   - Update `evidence-intake.ts`, `timeline.ts`, `report-shipment.ts`, `report-shipment-operator.ts` for `sms_message`.
   - Bind message intake provenance into `shipment.operator`, `purchase.operator`, and `meal.operator` via their respective `repo/report-bindings.ts` / operator report builders.
   - Wire `message_intake_process` into [`background-jobs.ts`](../../apps/web/src/server/worker/background-jobs.ts) and [`dispatch-v4.ts`](../../apps/web/src/server/workflows/background-tasks/dispatch-v4.ts).
   - Add 30-day receipt pruning to the daily `retention` job.

### Wave 3 — Web Observability (`/system/sources` & `/system/fetches`)

1. Wire `messageIntakeTimeline` in [`apps/web/src/domains/observability/server/repo/sources.ts`](../../apps/web/src/domains/observability/server/repo/sources.ts).
2. Add `MessageIntakePanel` (counts, recent receipts with `<EntityRefLink />` pills, 1-click Retry, and collapsible **"Test a message"** dry-run/live sandbox) in `apps/web/src/domains/system/ui/sources/message-intake.tsx` and mount in [`providers-detail-view.tsx`](../../apps/web/src/domains/system/ui/background/providers-detail-view.tsx).
3. `/system/fetches` automatically picks up `"receipt_page"` via `webFetchCaller.options`.

### Wave 4 — Apple App (`IngestMessageIntent`, On-Device Filter & Offline Retry)

1. Run `pnpm generate` to emit typed Swift models and `CubbyClient` methods.
2. Add `apps/apple/CubbyKit/Sources/CubbyKit/MessageIntake/`:
   - `MessageIntakeFilter.swift` (pure `Sendable`: hard OTP deny-list preserving locker/pickup codes, default-deny sender gate, positive cue matcher backed by cached `MessageIntakeRules` with baked-in defaults).
   - `MessageIntakeRulesStore.swift` (`UserDefaults`-cached, refreshed on app launch/foreground in `AppModel`).
   - `PendingMessageIntakeStore.swift` (bounded 50-item, 7d TTL, `completeUntilFirstUserAuthentication`, excluded from backup, flushed by `AppModel`).
3. Add `IngestMessageIntent` in [`apps/apple/App/Shared/Intents/WriteIntents.swift`](../../apps/apple/App/Shared/Intents/WriteIntents.swift):
   - `supportedModes = .background`, no `requestConfirmation`, returns `ReturnsValue<String>` (no dialog banner), stamps `receivedAt` once, queues offline/Keychain-unavailable errors (never retries `400`/`401`). Not added to `CubbyShortcuts` (preserves 9/10 AppShortcut slots).

---

## 4. Verification Checklist (Synthetic Data Only)

1. **Codegen & Static Checks:** `pnpm generate`, `pnpm check`, `pnpm apple check lint`.
2. **Server Unit & Integration Tests:**
   - `safety-filter.unit.test.ts` (OTP hard-drop, locker/pickup code allow, marketing drop, carrier & Toast cues).
   - `sms-shipment-parser.unit.test.ts` (UPS `1Z` + tomorrow window across DST/year rollover, FedEx `fedex.com/t/` digits, trackingless FedEx vendor alert, USPS/OnTrac/GOFO/UniUni/SpeedX).
   - `toast-receipt-parser.unit.test.ts` (Toast URL extraction, exact cent conservation pass/fail, `mealType` / `mealKind` inference).
   - `ingest-message.integration.test.ts` (day-scoped idempotency, `sms_message` inline write + `actor.runId` safety, trackingless 1:1 vs 0/2+ `unmatched`, Toast → `Vendor` + `ingestRetailerCapture` + `settleOrderEvidence` (`Purchase`) + `Meal` + `pendingContent` cleared, `dryRun: true` zero writes, and `<entity>.operator` coverage across shipment/purchase/meal).
   - `pnpm --dir apps/web exec vitest run --project mcp-contract` (updated MCP snapshot).
3. **Swift Tests (`CubbyKitTests`):** `MessageIntakeFilterTests.swift` (OTP block, locker-code pass, contact display-name default-deny, shortcode/RBM pass, server-rule override, `PendingMessageIntakeStore` enqueue/flush/401-drop).
4. **Post-Deploy & TestFlight Live Verification:**
   - Test via `/system/sources` **"Test a message"** (dry-run + live synthetic UPS/FedEx/Toast).
   - Create the 1 iOS Shortcuts automation (**Message → Sender: empty, Message Contains: `" "` → Run Immediately → Send Message to Cubby**).
   - Send a synthetic UPS text + fake OTP from a second number while iPhone is locked → verify silent execution, zero banner, OTP dropped on-device, and shipment recorded.
   - Replay 1 historical Toast receipt link via manual Shortcut to verify live `/system/fetches` (`receipt_page`), `Purchase` convergence, and `Meal` creation.
