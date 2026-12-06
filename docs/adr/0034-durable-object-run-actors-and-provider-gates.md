# ADR 0034: Durable Object Run actors and provider gates

Status: Implemented; delivered in four ships plus post-Ship-4 hardening (see [Delivery](#delivery)). Supersedes in part [ADR 0025](0025-radical-simplification-of-background-work.md) decisions 1, 2, 3 and 10, and moves the admission mechanism of [ADR 0030](0030-bounded-windows-for-routine-background-work.md) onto Durable Objects without changing its quiet-hours policy.

## Context

The Postgres `Pass` table hosts all resumable machinery: `run.execute` keyed by each Run, the recurring household passes, Run reconciliation and hosted-turn retirement. Every claim, lease renewal, cursor save, wait and retry is a Neon write. The drain pass renews its lease every 30 seconds, Shop backfill pages every 60 seconds, and a Run parked behind a provider refusal is rechecked by claiming its Pass. Each of those wakes Neon compute, so one rate-limited Run in a quiet household keeps Neon awake for hours.

Provider throttling has four shapes and no shared surface. `ShopAccountDurableObject` holds Shop OAuth and its HTTP 429 gate. `AiGatewayEgressDurableObject` holds AI permits, cooldowns and credit refusals. `CalendarFeedDurableObject` holds the CalDAV mirror and its publication alarm. Gmail's retry time is a Postgres column (`MailboxCursor.providerRetryAt`), so asking whether Gmail is throttled wakes Neon. System → Runs and the System NOC read `Run` and `Pass` from Neon on every open and refetch, so watching idle machinery keeps Neon awake too.

ADR 0025 rejected a whole-household SQLite Durable Object for domain data: it cannot cancel or time-bound a query and would rewrite tested Postgres money code. That rejection stands. This ADR moves machinery state only, and splits it so that no single object holds every Run's pages.

## Decision

### 1. Neon stays household truth

Neon Postgres keeps domain entities, the permanent `Run` archive, retained `Ask` answers, `Decision`, `ScopeState`, `WorkItem`, `RunStep` counts and `ScopeDirty`. Run ids are minted before any Durable Object work, so foreign keys from `AuditLog`, `AiUsage`, `MailHandlingReceipt`, `PhotoInventoryEvidence` and `ShopSyncWindowReceipt` keep pointing at Neon `Run` rows. Postgres `Pass` retires in Ship 4.

`ScopeDirty` rows are written inside the domain transaction that dirties them, so dirtiness commits atomically with the change. After commit the writer calls `HouseholdMachineryDurableObject.notifyDirty()`. The drain reads `ScopeDirty` only while that signal is set. Any recurring pass that already has Neon open also checks `ScopeDirty`, which recovers a signal lost between commit and notify without waking Neon on its own.

Durable Object SQLite holds machinery state: cursors, leases, waits, retry windows, admission grants, the provider credentials those objects already hold, and an active Run's uncommitted write-ahead log and fetch buffer. Nothing in a Durable Object becomes household truth until it commits to Neon. Losing an object loses at most a refetch or a restart of in-flight work.

### 2. Storage stack and dependencies

- Every new object extends `SqlDurableObject`, declares its tables with Drizzle `sqliteTable`, and migrates with `drizzle-orm/durable-sqlite/migrator` inside `blockConcurrencyWhile`, importing migration SQL with `?raw` as `gateway-egress-initialization.ts` does.
- `SqlDurableObject.onOperatorWrite?()` runs after a successful operator `--write`. Every alarm-driven object implements it to recompute its next alarm from its own tables, so a repaired row takes effect without a second step.
- All three roles are created with `locationHint: "wnam"`, beside the Worker placement and Neon.
- No new orchestration dependencies: no Effect-TS for this machinery (existing `effect` uses are unchanged), no `durable-utils` package and no Cloudflare Workflows. Calls between objects go through the in-repo `retryDoCall` helper in `apps/web/src/server/lib/do-retry.ts`. It retries only errors marked `retryable` and not `overloaded`, with full-jitter backoff. A call that is not idempotent carries an idempotency key or is not retried.

### 3. Provider gates

`ProviderGateState` (in `@cubby/schemas/provider-gate`) and `ProviderGateRpc` are the one contract for anything that throttles outbound work. The RPC is `gateState`, `configure`, `acquireOrPark`, `reportOutcome`, `cancelWaiter` and `clearGate`. Gate status is `open`, `rate_limited`, `quiet_hours`, `funding` or `disconnected`, with `blockedUntil`, the refusal streak and the waiting Run count.

- `acquireOrPark` never blocks. It grants a lease, or registers the Run as a waiter by priority (member before incremental before backfill) and returns the wait cause and retry time. The gate's own alarm wakes the highest-priority ready waiter when the window reopens, so parked Runs do not poll.
- `reportOutcome` clears the streak on success. On refusal it records the provider's retry-after, backing off exponentially to a cap on repeated refusals.
- Each gate publishes its changes to the doorbell and its summary to household machinery.

| Gate          | Object                         | Instance                               | Keeps in place                                                        |
| ------------- | ------------------------------ | -------------------------------------- | --------------------------------------------------------------------- |
| Gmail, future | `ProviderGateDurableObject`    | `PROVIDER_GATE` named per account      | New object; Gmail OAuth tokens stay in Better Auth's `account` table  |
| Shop          | `ShopAccountDurableObject`     | `SHOP_ACCOUNT` per member Ledger Party | OAuth tokens, device-login state and the HTTP 429 gate                |
| AI            | `AiGatewayEgressDurableObject` | `AI_GATEWAY_EGRESS` per gateway        | Permits, cooldowns, credit refusals and the ADR 0027 funding ladder   |
| CalDAV        | `CalendarFeedDurableObject`    | `CALENDAR_FEED`                        | CalDAV credentials, the SQLite mirror and its dirty-publication alarm |

Existing objects keep their class names, bindings and stored data, so no member reconnects or re-authorizes. Adopting the contract adds methods and at most additive migrations. Gmail's retry window moves into its gate, and `MailboxCursor.providerRetryAt` drops with its last reader. Funding refusals map to `funding`, and CalDAV publication deferred by quiet hours maps to `quiet_hours`.

### 4. Run actors

`RunDurableObject` (binding `RUN`) is one object per active Run, named by the Run id. Routine starters derive the Run id from their schedule slot, so a duplicated start reaches the same object. Its tables are:

- `run_meta`: one row with purpose, trigger, admission grant, status, wait cause, gate key, retry time, attempts, last error and commit sequence.
- `cursor_state`: per-step cursors such as provider pagination tokens and date windows, replacing `Pass.cursor` and `RunStep.cursor`.
- `pending_commit`: the intent-first write-ahead log. Each Neon batch is appended with its sequence number before its transaction begins and marked committed after Neon acknowledges it. Uncommitted entries replay on restart.
- `step_log`: ordered page and step entries for RunHealth and diagnostics while the Run is live.
- `fetch_buffer`: provider pages fetched but not yet committed, bounded per purpose. A full buffer forces a flush before the next fetch.

The lifecycle:

1. **Start, intent first.** A member start operation first creates the object, which records `run_meta` as starting and arms a confirmation alarm. The operation then inserts the Neon `Run` row in its transaction and confirms the object after commit. An unconfirmed object checks Neon once for its `Run` row and deletes itself if the row is absent. A routine Run inserts its Neon `Run` row in its first commit batch, with `commitSeq` 1, so a routine Run with nothing to commit leaves only its machinery history entry.
2. **One bounded unit per alarm.** Each turn acquires a gate lease, fetches one page into `fetch_buffer`, advances `cursor_state`, appends to `step_log` and sets the next alarm, provider pacing included. Pages between commits never touch Neon.
3. **Batched, fenced, idempotent commits.** A batch writes its domain rows, `ScopeDirty`, receipts, `RunStep` counts and Run progress in one Neon transaction fenced on a new `Run.commitSeq` column: `UPDATE "Run" SET "commitSeq" = $n WHERE id = $run AND "commitSeq" = $n - 1`. A fence miss where `commitSeq` is already at least `$n` means the batch landed, so the object marks it committed without rewriting. Domain writes in a batch upsert on natural keys, so a replay after a lost acknowledgement changes nothing. A batch flushes at its row or byte bound, before any wait longer than the flush horizon, on cancellation and at completion, so a parked Run never holds uncommitted evidence.
4. **Waits.** A gate refusal parks the Run as a gate waiter and sets its own alarm to the retry time as a backstop; the gate wakes it sooner if the window reopens. At first claim the object asks household machinery for admission. Routine Runs park until 07:00 Pacific, and a member Run that stalls on a gate overnight releases its admission, as ADR 0030 requires.
5. **Finish.** Completion, cancellation and terminal failure flush every pending batch, write the final receipt to Neon `Run` and `RunStep` (status, outcome, finish time, counts, and for failures the last step-log entries and error), report `finishRun` to machinery, ring the doorbell, then call `deleteAll()`, which also clears the alarm.

Agent-hosted purposes keep `PurchaseImportRunAgent` as the hosted Pi turn host under 4-slot `coordinator_slots` leases in `HouseholdMachineryDurableObject`. The Run actor owns the Run's lifecycle, waits and commits, and asks the agent for each turn. The `run.execute`, `runs.reconcile` and `fields.reconcile` passes retired in Ship 4; `runs.retire-hosted-turns` remains as a daily upkeep pass on `HouseholdMachineryDurableObject` to retire obsolete hosted Pi `Ask` turns after Runs end. `RunStep` summary counts stay in Neon for Run detail and reports, while in-flight per-page step cursors and active pause deadlines live in `RunDurableObject.cursor_state` (skipping zero-delta cursor-only Neon writes and flushing to Neon on step completion, pause, cancellation, heartbeat, and manual `reconcile_records` sweeps).

### 5. Household machinery

`HouseholdMachineryDurableObject` (binding `HOUSEHOLD_MACHINERY`) is a singleton named `household`. It owns:

- `active_runs`: every live Run plus the 100 most recently finished, maintained by `upsertRun` and `finishRun`. System → Runs page 1, RunHealth for live Runs and the NOC read it without Neon. Filtered views, later pages and finished Run detail read the Neon archive.
- `scheduled_passes`: every recurring pass that is not a Run (`household.drain`, `derived.snapshot`, `location.inventory`, `retention`, `calendar.invalidate`, `kernel.recheck-cause`, `runs.retire-hosted-turns`, `statement.classify-history`, `probe.release`, `funding.resume`, `oauth.prune`, `daily.maintenance`, the text and photo embedding syncs, `image.metadata`, `mail.admission-release` and the purchase census passes), each with its due time, wait cause, cursor and daylight yield. `purchase.mailbox-discovery` runs hourly during daytime (`07:00–22:00 PT`) with a zero-work Gmail history delta pre-check so quiet hours and empty checks create no `Run` rows; `shop.discovery` stays twice daily (`07:00` & `19:00 PT`); `probe.release` and `funding.resume` only dispatch when `HouseholdMachineryDurableObject` sees parked probe or funding waiters.
- Admission: quiet-hours admission for the passes it hosts and for Run actors, and `sweep_turn`. Sweeps wait in a first-in, first-out turn list here, and a finishing Sweep wakes the next.
- `dirty_signal`: `notifyDirty()` increments a DO-local monotonic `dirty_seq`, sets the flag and arms the drain. Member-originated dirt drains at once, and routine dirt waits for 07:00 Pacific. The drain passes back its dispatched `dirty_seq` to `markDirtyDrained`, avoiding Worker-vs-DO clock skew when clearing the flag.

One alarm covers the earliest due pass, a pending drain, the next quiet-hours boundary with parked work, the next daytime hourly Gmail slot and a stale-Run check. The stale-Run check queries `RunDurableObject.state()` on stale `active_runs` entries, auto-prunes ghost entries whose actor already tore down (`status === "empty"`), and wakes live actors without reading Neon. In Ship 4 the kernel wake marker and urgent wake recovery moved here from `DatabaseFreshnessDurableObject`, which keeps doorbell sockets, session cache and observability snapshot cache. The hourly cron only pings machinery, which decides from its own tables whether anything is due.

### 6. Real-time UI

- Machinery, Run actors and gates ring the existing `DatabaseFreshness` doorbell through `publishChanges` on the `household.changed` topic, using the change keys `machinery`, `run` and `providerGate`. There is no new socket or topic, and a missed ring costs latency only.
- RunHealth is one generic component for every purpose. Live Runs read their state from machinery, and `externalGate` carries the blocking gate's state.
- The NOC counts down to each scheduled pass's due time, each parked Run's retry time and each gate's `blockedUntil`, computed in the browser from absolute timestamps.
- System shows one generic Provider Gates card per gate from `ProviderGateState`, with a provider-specific detail slot: Shop device login and limit streak, AI funding buckets, CalDAV publication generation and Gmail mailbox.

### 7. Operator SQL

The `do-sql` CLI and Cubby MCP reach machinery, gate and Run objects through `SqlDurableObject.operatorSql`, addressed by object id or by name (`household`, a gate key or a Run id). `machinery_read` gains a read-only action for schema and one `SELECT`; `machinery` gains a break-glass write action for one `INSERT`, `UPDATE` or `DELETE`. Both keep the single-statement admission, row and byte caps and reserved-table refusal of `operatorSql`.

Writes require a member actor and are never available to hosted Pi Runs. Both the `durable-object-sql` entrypoint and the MCP `maintenance.do_sql_write` handler emit structured operator audit logs (actor user, binding, object, and row counts) for every call. `onOperatorWrite` rearms the object's alarm. Household data in Neon still changes only through Cubby operations. This replaces ADR 0025's ban on agent-supplied SQL for these machinery objects only.

## Delivery

Four sequential ships. Each deploys to production and is verified before the next begins.

1. **Gates, machinery, UI and harness.** This ADR; `ProviderGateState` and `ProviderGateRpc`; `ProviderGateDurableObject` wired for Gmail (with `MailboxCursor.providerRetryAt` retired in Ship 2 once `mail_discovery` moves onto `RunDO`); Shop, AI egress and CalDAV adopt the contract; `HouseholdMachineryDurableObject` with `active_runs`, `dirty_signal` and `notifyDirty` from `ScopeDirty` writers; the doorbell keys, RunHealth `externalGate`, NOC countdowns and Provider Gates cards; operator SQL for the new bindings with `onOperatorWrite` and named DO routing (`--name`); `retryDoCall`. The harness runs the object classes in the `workers` Vitest project on Miniflare alongside Postgres integration contracts, with synthetic provider fakes, explicit alarm stepping and injected faults. Verify: all four gates appear with live state, and opening System → Runs and the NOC shows exact external retry countdowns.
2. **Run actor pilot on `shop_sync` and `mail_discovery`.** `RunDurableObject` and its tables, `Run.commitSeq`, intent-first start and fenced batch commits. Shop pacing and Gmail paging go through their gates, and these purposes create no `run.execute` Pass. Verify in the harness: a crash after fetch, after the log append and after commit before acknowledgement each resume without loss or duplication, and gate park and wake order holds. Verify in production: a Shop backfill parked on HTTP 429 leaves Neon suspended until the window reopens, `ShopSyncWindowReceipt` and `shopOrder` counts match a Pass-hosted baseline window, and child `mail_import` Runs still link through `parentRunId`.
3. **Remaining Run purposes and heavy-pass fixes.** Every other purpose in `EXECUTED_RUN_PURPOSES` moves; Sweeps take `sweep_turn` from machinery; the three Run passes and the Run-owned `RunStep` columns retire. While moving, fix the patterns that make passes heavy: lease renewals written to Neon every 30 seconds disappear; growing provider cursors, such as Shop's base64 cursor that embeds every seen order, live in `cursor_state`; per-row Neon round trips inside a page become one set-based statement per batch; recovery scans that run on every page, such as `recoverMissedWork` in purchase discovery, run once per Run start; working sets that each page reloads stay in Run actor tables. Verify: each purpose completes a production Run with receipts of the Pass-hosted shape, and no live `run.execute` Pass remains.
4. **Recurring passes, `Pass` retirement and `mail_discovery` cleanup.** Each scheduled pass moved into machinery with its cadence, priority and restart policy (with `statement.classify-history` selection migrated to `StatementHistorySelection`). The kernel wake marker and recovery queue moved into `HouseholdMachineryDurableObject`, and the hourly cron only pings machinery. Work flow reads machinery history and the Neon `Run` archive instead of Pass timestamps. `Pass` dropped in `20261206002040_ship4_statement_history_drop_pass` after adopting live legacy Runs (`commitSeq = 0`), migrating `run.execute:%` `AskScope` rows to `scopeKind = 'run'`, and verifying no active non-migrated Pass rows remained. For `mail_discovery` storage hygiene, ongoing retention compacts bulky `Run.progress.page` keys after 14 days and strips `Run.input` after 14 days for completed Runs and 30 days for failed Runs (with an explicit retry refusal guard); routine `new_mail` checks probe Gmail's history delta before creating a `Run` row, and slim `mail_discovery` Runs store only their own scope's query rather than the full vendor roster. Verify: the `Pass` table is gone, Neon idles across a full night, and the census counts are recorded in the PR.

## Consequences

- Neon wakes for domain work, Run commits and member reads. Paced, gated and parked work waits in Durable Object alarms.
- During Ships 1 to 3, work is hosted in Postgres or in Durable Objects, but each item has exactly one host. Machinery's summaries of Pass-hosted work are display-only.
- Live machinery state is in SQLite, so diagnosis uses operator SQL, RunHealth and the Provider Gates cards. After `deleteAll()`, a finished Run's detail is what its Neon receipt and `RunStep` rows keep.
- Each Run actor is single-threaded, which matches its gate's serialization. The machinery singleton does small SQLite work per call and is never on a domain read path; `notifyDirty` is its only call per domain write that dirties scopes.
- Deploys restart objects but keep their alarms and storage. An interrupted alarm turn reruns, and its commit fence makes the rerun safe.

## Rejected alternatives

- **Keep `Pass` and tune its intervals**: every wait and lease is still a Neon write, so a parked Run still keeps Neon awake.
- **A whole-household SQLite Durable Object for domain data**: still rejected for ADR 0025's reasons. Only machinery moves.
- **Run state inside the machinery singleton**: one object would serialize every Run's paging and hold every fetch buffer.
- **One gate class for every provider**: moving Shop, AI and CalDAV state into it forces re-authorization and rewrites tested funding code. A shared contract gives the same uniform UI.
- **Cloudflare Workflows**: its step state cannot be inspected or repaired with operator SQL, and provider gates would still need Durable Objects beside it.
- **Effect-TS orchestration or `durable-utils`**: retry on retryable errors, alarm loops and Drizzle migrations are each a small in-repo piece, and a dependency on the hottest path adds upgrade surface.
