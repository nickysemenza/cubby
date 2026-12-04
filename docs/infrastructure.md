# Infrastructure dependencies

This file is Cubby's infrastructure-as-documentation source of truth. It is
the reconstruction checklist in lieu of Terraform: every production dependency
should have an owner, a stable identifier, a creation or configuration path,
and a verification command here. Secret **names** belong here; secret values do
not.

The provider remains authoritative for live state. When this file and a
provider disagree, investigate the drift before changing or deleting anything.
Update this file in the same pull request that adds or removes an infrastructure
dependency.

## Production topology

| Concern                       | Provider                            | Production resource                                                                                 |
| ----------------------------- | ----------------------------------- | --------------------------------------------------------------------------------------------------- |
| Web application and APIs      | Cloudflare Workers                  | Worker `cubby`, custom domain `cubby.nickysemenza.com`                                              |
| Purchase-import orchestration | Agents SDK + pi-durable             | Worker `cubby`: `run.execute` Pass, Durable Object `PurchaseImportRunAgent`, Worker Loader `LOADER` |
| PostgreSQL                    | Neon through Cloudflare Hyperdrive  | One Neon origin, three Hyperdrive configurations                                                    |
| Images and documents          | Cloudflare R2                       | Bucket `foo`, public origin `https://media.nickysemenza.com`                                        |
| Product lookup                | Main Worker + PostgreSQL            | `UpcLookupCache` table, upcitemdb fallback (no key)                                                 |
| USDA food data                | Cloudflare Workers + R2             | Worker `cubby`: Durable Object `UsdaReleaseDurableObject`, R2 `cubby-usda-releases`                 |
| AI routing                    | Cloudflare AI Gateway               | Gateway `cubby`, Workers AI binding `AI`                                                            |
| Browser rendering             | Cloudflare Browser Run              | Worker `cubby`, binding `BROWSER` (Quick Actions fallback)                                          |
| ChatGPT plan usage            | OpenAI OAuth + Responses API        | Worker `cubby`, SQLite Durable Object `ChatGptPlanDurableObject`, binding `CHATGPT_PLAN`            |
| Semantic vectors              | Cloudflare Vectorize                | `cubby-openai-text-embedding-3-small-1536`                                                          |
| Gmail discovery               | Google Cloud                        | Project `cubby-481519`, Gmail API, OAuth web client                                                 |
| Inbound email                 | Cloudflare Email Routing            | Subdomain `cubby.nickysemenza.com`, `inbox@cubby.nickysemenza.com` → Worker `cubby`                 |
| Errors                        | Sentry                              | Web/Workers project represented by the checked-in DSN; separate `cubby-apple` project               |
| Worker logs and traces        | Cloudflare Workers Observability    | Native traces; logs also exported through `grafana-logs`                                            |
| Operational and MCP telemetry | Cloudflare Workers Analytics Engine | Dataset `cubby_telemetry` (`TELEMETRY` binding); queried via Analytics Engine SQL API               |
| Deployment                    | GitHub Actions                      | `.github/workflows/deploy.yaml` on `main`                                                           |
| Native clients                | Apple Developer/Xcode               | Associated domain `cubby.nickysemenza.com`; locally installed iOS/macOS apps                        |

The checked-in provider configurations are:

- [`apps/web/cloudflare.config.ts`](../apps/web/cloudflare.config.ts)
- [`.github/workflows/deploy.yaml`](../.github/workflows/deploy.yaml)

## Cloudflare

Account ID: `9f10f078d35d86c78dedece2300a6b88`.

### Main Worker

[`apps/web/cloudflare.config.ts`](../apps/web/cloudflare.config.ts) owns Worker
bindings, Durable Objects, queues, placement, asset routing, crons and plaintext
variables. Deploy creates/updates those resources. This page records provider
state and reconstruction constraints that configuration cannot reproduce.

Vectorize's string metadata index is named `entityType`: that provider-side
name predates `entityKind` and must remain when recreating the index.

One-time creation commands that cannot be inferred or safely rerun by deploy:

```bash
pnpm --dir apps/web exec cf queues create --queue-name cubby-background
pnpm --dir apps/web exec cf queues create --queue-name cubby-telemetry
pnpm --dir apps/web exec cf vectorize create \
  --name cubby-openai-text-embedding-3-small-1536 \
  --index-config-dimensions 1536 --index-config-metric cosine
pnpm --dir apps/web exec cf vectorize metadata-index create \
  cubby-openai-text-embedding-3-small-1536 \
  --property-name entityType --index-type string
```

The Durable Object namespaces, bindings, consumers, crons and route are created
or updated by `cf deploy` from the checked-in configuration's Build Output.

### Background work

Postgres kernel claims own background execution;
[kernel work](jobs.md) owns the runtime contract and
[ADR 0029](adr/0029-evidence-facts-and-reconcilers.md) the coordination decision. The infrastructure it depends on:

- `cubby-background` carries wake permits. Up to eight queued permits share a delivery with zero collection delay. Each admitted batch invokes the kernel runner within a bounded time budget, then schedules the next durable deadline. A database or transport failure retries the delivery.
- The household `DB_FRESHNESS` Durable Object holds the single pending future kernel wake. Before sending an immediate kernel or device-ring permit, or with a winning admitted deadline offer, the producer arms an alarm in it. The consumer acknowledges that permit’s token after processing the batch and offering successor deadlines. The alarm retries an outstanding permit four times with backoff, then retains it for a daytime check.
- AI usage telemetry (`ai_usage` rows in Postgres `AiUsage`) has its separate `cubby-telemetry` queue. High-volume MCP tool-call telemetry (`mcp_tool_call`) and per-invocation Hyperdrive/database metrics (`db_op`) write synchronously to the `cubby_telemetry` Workers Analytics Engine dataset (`TELEMETRY` binding) without waking Postgres.
- At 07:00 and 19:00 Pacific Cubby checks for mail and recovers pending work. New automatic work waits from 23:00 to 07:00 Pacific. Member requests, admitted work and time-sensitive deliveries can wake the kernel overnight.

### Worker startup

The agent runtime (Agents SDK, pi-durable, MCP client) stays off every page
request: the exported Durable Object is a shell that loads
`server/domains/purchase-agent/service/run-agent.ts` on its first event, and the
dispatch Pass loads the host when its Run is due.
`apps/web/tooling/checks/check-server-closure.ts` reports the static entry,
browser API bootstrap, combined page path and total output; the API bootstrap
includes the dispatch adapter's static imports, while individual operation
loaders stay separate. Startup lifecycle/progress/admission modules import the
database helpers' `core` and `query` modules directly, because the barrel also
initializes relation loaders and CRUD dependencies. Refresh admission keeps its
slot query and lock in a lightweight module without AI policy, discovery or the
generated entity catalog. Byte counts are informational, not CI limits: a size
threshold alone does not establish a startup or request-time regression. The
build still rejects leaked fixture code and Sentry build-time instrumentation.

Module-scope work in the entry closure runs on every isolate start; construct
expensive objects (an `Intl.Segmenter`, compiled tables) on first use. To
profile startup, build with `pnpm --dir apps/web build:cf`, copy
`.cloudflare/output/v0/workers/default/bundle` without `*.map` into an ignored
directory beside a `wrangler.jsonc` that sets `main: "bundle/index.js"`,
`no_bundle: true`, `find_additional_modules: true`, the Worker's compatibility
date and flags, and module rules for `**/*.js` (ESModule), `**/*.wasm`
(CompiledWasm), `**/*.{md,css}` (Text) and `**/*.json` (Data), then run
`wrangler check startup --cwd <dir>`. The CPU profile is local and sampled at
about 1 ms; repeat it and compare module shares, not absolute times. Cold
latency is mostly outside this profile: production traces carry
`cubby.worker.first_invocation`, and comparing the root span with
`cf.app.entry` separates platform isolate start from handler time.

### Purchase agent

The purchase agent coordinates import Runs inside Worker `cubby`. Its
checked-in configuration in `apps/web/cloudflare.config.ts` is the SQLite
Durable Object class `PurchaseImportRunAgent` (binding `PURCHASE_IMPORT_RUN`,
one instance per Run), the Dynamic Workers loader binding `LOADER` (used to run
read-only Code Mode scripts in fresh `globalOutbound: null` isolates), and the
`run.execute` kernel Pass. Runtime behavior, model context, observation and the
agent's **trust boundary** (no `env`, Run-bound services, delegated MCP, the
`cubby/purchase-agent-boundary` lint rule) are in the
[purchase-import module guide](../apps/web/src/server/domains/purchase-import/service/README.md#purchase-agent).

The fixed public OAuth client id is `cubby-purchase-agent`. It uses
authorization code + PKCE, `offline_access`, no client secret, and the callback
`https://cubby.nickysemenza.com/api/import/agent/oauth/callback`. The web Worker
provisions the client idempotently when authorization begins. Better Auth's
`oauth_refresh_token` row is the revocable grant; its value is never copied to
the agent. The web Worker mints five-minute, Run-bound delegation tokens for MCP
calls and rechecks the live grant and Run ownership on every request.

Pi-durable conversations live in the coordinator's Durable Object, so moving
the class between Workers or replacing it does not carry them over: terminate
the Runs whose coordinator is active (`running` and `paused_*`) before such a
deploy. Pass dispatch intent remains in Postgres; coordinator SQLite receipts and
conversations must be preserved across that change.

Pi model calls and durable phases use `@cubby/worker-tracing/pi` under the
Workers invocation that starts them. Spans are complete only when their work
finishes inside that invocation. Coordinator work continuing after a submit or wake
returns is force-closed with `span_not_ended` and may lack custom metadata;
this warning does not establish a provider failure or canceled work. Keeping a
Durable Object alive does not keep its originating invocation trace open.
Use retained AI usage rows for per-call model, tokens, cost and outcome.

Completed agent spans carry the Run id and purpose; single-shot calls carry
their feature and operation. Only approved scalar metadata (model, tokens,
tool, phase and outcome) is exported. Prompts, completions, tool arguments and
provider error messages stay out of these spans. SDK events become bounded
per-name counts and last-event metadata; native trace links are not synthesized
across Durable Object wakes.

Each member authorizes once from Settings. Verify the client/grant without
printing token values:

```sql
SELECT c.client_id, c.token_endpoint_auth_method, c.require_pkce,
  count(r.id) AS active_grants
FROM oauth_client c
LEFT JOIN oauth_refresh_token r
  ON r.client_id = c.client_id AND r.revoked IS NULL
WHERE c.client_id = 'cubby-purchase-agent'
GROUP BY c.client_id, c.token_endpoint_auth_method, c.require_pkce;
```

### PostgreSQL and Hyperdrive

Neon owns the PostgreSQL database; the Neon console owns the production compute
range and `max_connections`. Production compute autoscales between 1 and 4 CU and keeps
scale-to-zero (300 s idle) by choice: the first query after an idle gap waits
for compute start (about 0.5 s median, 0.9 s p90), visible as a long
`db.connect.phase.startup` on `db.client.connect`. The range belongs to the
production endpoint: changing the project's default compute range does not
resize an existing endpoint.

All three Hyperdrive configurations share origin compute. The cached pool needs
headroom for short reads while expensive reads are running. Pool caps are soft
limits, not interactive connection reservations. An idle database can still leave Hyperdrive
no origin slots: open and lock-waiting transactions each pin an origin
connection, so inspect transaction age, `pg_blocking_pids` and advisory lock
holders before raising capacity. Keep them below database
capacity and measure origin waits and query execution together before raising
them; more connections cannot remove expensive query work. Builds and
deployments do not manage these caps, and neither the caps nor the separate
background configuration explains slow connect startup: measure connect
startup, origin admission and SQL execution separately. Telemetry concurrency
remains 1.

An MCP invocation opens at most two strong connections and one cached connection.
Both pools time out a checkout after three seconds. Sweep selection reads each
record snapshot in turn. Inside a write transaction, member lookups and
database-backed services use its connection. The second strong connection
admits upload reservations that must survive rollback. The cached binding serves
bounded-stale reads. Other HTTP invocations can open two connections on each binding
so ordinary browser reads can overlap page enrichment. Its pools close
once the response body finishes (or the handler throws, without delaying the
error) and every `waitUntil` task it registered has settled (`withRequestDb`);
an upgraded socket keeps pg's idle timeout. Four database sockets leave two of
the Worker's six outbound connection slots for provider/DO/storage/telemetry
calls. One Worker serves all events.

Interactive operation queries cap PostgreSQL statements at 30 seconds. MCP
queries also fit their remaining transport budget and reserve time to return
the original SQLSTATE `57014` diagnostic. A shorter limit set by an operation
or a Work read still applies. PostgreSQL enforces the limit on the connection
that runs the statement. Writes, workflow streams, background invocations, and
tasks registered with `afterResponse` use their own limits.

| Production Neon role | Binding and origin connection limit                                                            | PostgreSQL `statement_timeout` and Worker binding          | Purpose                                                                                                                                   |
| -------------------- | ---------------------------------------------------------------------------------------------- | ---------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `neondb_owner`       | `HYPERDRIVE_BACKGROUND` (`cubby-background`, 32) and `PRODUCTION_DIRECT_DATABASE_URL` (direct) | `0` (unbounded)                                            | Schema owner for migrations and background queue, cron and Durable Object work.                                                           |
| `cubby_interactive`  | `HYPERDRIVE` (`cubby-db`, 16, caching disabled)                                                | `30s` (`HYPERDRIVE_STRONG_STATEMENT_TIMEOUT_MS = "30000"`) | Read/write role for strong interactive reads and mutations. Autocommit statements inherit the limit without a round trip for `SET LOCAL`. |
| `cubby_cached_read`  | `HYPERDRIVE_CACHED` (`cubby-db-cached`, 8, caching enabled)                                    | `30s` (`HYPERDRIVE_CACHED_STATEMENT_TIMEOUT_MS = "30000"`) | Read-only role for bounded-stale browser reads. Autocommit keeps those reads eligible for Hyperdrive query caching.                       |

Keep each timeout binding aligned with its origin login when rotating credentials.
A tighter read deadline or a binding configured with `0` applies the read limit
with `SET LOCAL` inside a transaction.

#### Background connection budget

Background queue permits and the cron tick run in the placed default fetch
handler, next to Postgres: [placement](https://developers.cloudflare.com/workers/configuration/placement/#placement-behavior)
applies to fetch, not queue or scheduled events. The event handler forwards the
event through the `BACKGROUND_WORKER` self service binding to
`/__internal/background` with a key derived from `BETTER_AUTH_SECRET`; any other
request to that path gets 404. The callee settles each message and the caller
applies those outcomes. A 404 from the callee (an old version, a key mismatch)
runs the event in place and records `cubby.forward = fallback`; any other
failure throws, as the same failure in place would. The caller opens no pool
while it forwards, so a forwarded event still holds one pool, in the callee.
Placed spans use `cubby.workload = queue.placed` or `scheduled.placed`, and the
callee returns its request's `cf-placement`, which the caller records as
`cloudflare.forwarded_placement`; span `cloudflare.colo` names the ingress colo,
so placed latency shows in Postgres span durations, not colo.
Forwarding failures retain event kind, fetch/response phase, HTTP status,
elapsed time, placement and the response's Cloudflare ray in the Sentry error
context. Placed execution failures capture the original exception with event
kind and elapsed time. Neither context records envelopes or response bodies.
Both preserve an unknown execution outcome: transport failure or a thrown
callee does not establish that no work committed, so neither resends inline.
Local dev and the workerd harness have no binding and run events in place.

Urgent wake recovery replays up to 50 pending tokens in one queue permit.
Before opening Postgres, the consumer admits that replay round once, drops
settled copies, and lets a delayed batch claim outstanding tokens. A successful drain acknowledges only the tokens in its replay round.
Original permits carry their own intent and can still drain when the recovery
owner is unavailable. Recovery preserves pending deadline markers and rings
device work once per delivered group. Four unacknowledged replay rounds back off for 1, 2, 4 and 5 minutes before parking until a daytime check. A due row that no worker claims gets four jittered retries over at most 281.25 seconds.

Every background invocation that accesses Postgres holds exactly one shared
two-socket pool on `HYPERDRIVE_BACKGROUND` (`withInvocationDb`); both database roles
resolve to it, and it closes when the invocation finishes. Code called inline
from an invocation that already holds a scope (a purchase dispatch delivering
to its coordinator's services, for example) reuses that pool instead of opening
a second one. The invariant is

`2 × (background max_concurrency + telemetry max_concurrency + cron + live Durable Object requests) ≤ 32` (the background origin cap)

The queue consumers' `max_concurrency` bounds permit and telemetry
invocations: six background (`packages/shared/src/background-queue-consumer.json`)
and one telemetry (`apps/web/cloudflare.config.ts`). With one cron invocation
and up to four coordinator RPCs, this accounts for 24 sockets and leaves eight
for other Durable Object requests. The coordinator limit leaves two of the six
background deliveries available for other kernel work. These are pool budgets, with origin-slot
timeouts handled as transient contention.

A purchase coordinator (one `PurchaseImportRunAgent` per import Run) executes
under the Run's `run.execute` claim. It yields on Pi scheduler notifications
and releases the claim when parked. New sends stop two minutes from page
entry, leaving time for the gateway's ten-minute limit and settlement. Agent
effects fence on the Run's claim. Lifecycle
alarms and durable member prompts bring forward the Run Pass.

Past the budget, Hyperdrive queues for an origin slot and then fails the query
with SQLSTATE 58000 "Timed out while waiting for an open slot in the pool".
Those failures are transient (no attempts spent; see [kernel work](jobs.md#waits-and-limits)),
so exceeding the budget slows work rather than losing it.

Watch for the margin running out:

- `58000` pool-slot timeouts in Sentry, grouped by queue and kernel traces, and coordinator admission faults on purchase Runs.
- `waitCause` and `lastError` on kernel claims
  and growing waits in the machinery panel.
- Long `db.acquire` spans on queue, cron and Durable Object traces.
- The background configuration's origin connection count in the Hyperdrive
  dashboard approaching 32.
- Live `run.execute` claims in `household.coordinator-pages` show coordinator
  slot occupancy. Check coordinator deadlines and transport diagnostics for retries.

Raise `max_concurrency` only with the origin cap, and only after measuring pool
waits.

Editing Neon's autoscaling bounds restarts the endpoint and disconnects active
sessions; automatic resizing within those bounds does not. Apply a range change
away from critical writes or migrations, then verify reconnects and read
latency. Reverting the range also restarts the endpoint. See
[Neon compute management](https://neon.com/docs/manage/computes) and
[Hyperdrive pool tuning](https://developers.cloudflare.com/hyperdrive/configuration/tune-connection-pool/).

Runtime database roles use Hyperdrive bindings to the same direct Neon origin:

| Binding                 | Purpose                                                              |
| ----------------------- | -------------------------------------------------------------------- |
| `HYPERDRIVE`            | Authoritative reads and writes; caching disabled.                    |
| `HYPERDRIVE_CACHED`     | Ordinary bounded-stale display reads.                                |
| `HYPERDRIVE_BACKGROUND` | `withInvocationDb` queue/cron/DO/coordinator work; caching disabled. |

Hyperdrive configurations and their origin/cache limits are operator-managed.
Builds and deployments do not create configurations, tune pools, restart them
or change credentials. The background binding must reference an existing
approved configuration before release. Local/test profiles substitute the
guarded checkout URL for all three bindings. The per-invocation code budget
reserves connection slots for non-database subrequests independently of
provider pool settings.

Local `.env` and CI use `DATABASE_URL`. Deployed Worker code receives the
database URLs from Hyperdrive and does not need a `DATABASE_URL` secret.

### R2 and media domain

The main app accesses bucket `foo` through the native R2 binding `MEDIA_BUCKET`
with key prefix `cubby` and public origin `https://media.nickysemenza.com`.
Client uploads and companion downloads use short-lived HMAC-SHA256 signed Worker
capability URLs (`/api/uploads?token=...&exp=...` and
`/api/media-grants?token=...&exp=...`, signed with `BETTER_AUTH_SECRET`), which
stream directly into `MEDIA_BUCKET` without waking Postgres or carrying S3
credentials. R2 `object-create` Event Notifications on prefixes `cubby/images/`
and `cubby/documents/` deliver to `cubby-background` to verify unverified
uploaded rows and schedule EXIF metadata extraction idempotently.

USDA releases live in a second bucket, `cubby-usda-releases`, read through the
main Worker's native R2 binding `USDA_RELEASES`. Each release is a `YYYY-MM/`
prefix of gzipped NDJSON shards and a `manifest.json`; the release Durable
Object copies the active one into its own SQLite storage. Publishing a release
is in [development](development.md).

Cloudflare DNS and the R2 custom-domain configuration must route
`media.nickysemenza.com` to the main bucket. Client image display still uses
Cloudflare Image Resizing (`/cdn-cgi/image`) at that origin. Server-side vision
analysis renditions stream originals up to 20 MB straight from `MEDIA_BUCKET`
into the `IMAGES` binding (`env.IMAGES`) for bounded JPEG output (staying within
Images Free's 5,000 unique transforms/month), falling back to the edge HTTP
path for >20 MB originals and to Rust/WASM (`recipebridge`) for damaged PNGs
and private email attachments; subject cutouts remain on Apple Vision.

### Browser Run

[`apps/web/cloudflare.config.ts`](../apps/web/cloudflare.config.ts) declares the
`BROWSER` binding (`bindings.browser({})`), exposed to Worker code as
`env.BROWSER` (`BrowserRun` via `getBrowser()` in `apps/web/src/server/cf-env.ts`).
No separate API token or Puppeteer/Playwright bundle is required: `scraper.ts`
calls the Workers-native Quick Actions binding methods
`env.BROWSER.quickAction("content", ...)` and
`env.BROWSER.quickAction("markdown", ...)`.

Usage is fallback-only so ordinary fetches stay fast and cheap:

- Recipe scraping (`scrapeToImportRecipe`) runs a plain HTTP fetch first and
  falls back to `quickAction("content", ...)` only when the origin returns a
  bot-block status (`403`, `406`, `429`, `503`) or HTML without usable recipe
  content. Manual HTML paste (`recipe.parseHtml`) remains the escape hatch when
  a site blocks automated browsers as well.
- Product enrichment exposes an opt-in page-Markdown fetch
  (`product_enrichment_read.fetch_page_markdown` ->
  `fetchPageMarkdownWithBrowserFallback`) that converts direct HTTP HTML to
  Markdown first and falls back to `quickAction("markdown", ...)` on bot-block
  statuses or JavaScript-only/challenge shells.
- Every URL (and any `meta.finalUrl` redirect target returned by Browser Run)
  passes `@cubby/shared/external-fetch` `validateExternalHttpUrl` before being
  fetched or accepted, blocking loopback, private/link-local IPs, credentials,
  and non-HTTP(S) schemes.
- Local development (`apps/web/tooling/dev/config.ts`) and `workerd-harness`
  omit `BROWSER` by default; integration-enabled dev profiles bind it with
  `dev: { remote: true }`.
- Billing: Workers Paid includes **10 free browser hours/month** across Browser
  Run, then `$0.09` per additional browser hour. Quick Actions are billed on
  browser hours only (no concurrent-browser charge), block images, media, fonts,
  and stylesheets to minimize browser time, and report per-request time via the
  `X-Browser-Ms-Used` response header.

### Inbound email routing

Household members can forward messages directly to a single inbox on the
`cubby.nickysemenza.com` subdomain (`inbox@cubby.nickysemenza.com`, with
optional `+tag` subaddressing such as `inbox+purchase@cubby.nickysemenza.com`,
`inbox+recipe@cubby.nickysemenza.com`, or `inbox+manual@cubby.nickysemenza.com`)
alongside scheduled Gmail discovery.

One-time Cloudflare setup (scoped strictly to the `cubby.nickysemenza.com`
subdomain so apex `nickysemenza.com` MX records stay untouched):

1. In the Cloudflare dashboard for the `nickysemenza.com` zone, go to
   **Email → Email Routing → Settings → Subdomains** and enable Email Routing on
   `cubby.nickysemenza.com`. Cloudflare adds the required subdomain MX and SPF
   TXT DNS records for `cubby.nickysemenza.com`.
2. Under **Email → Email Routing → Routing rules** for `cubby.nickysemenza.com`:
   - Route `inbox@cubby.nickysemenza.com` (and enable subdomain subaddressing or
     use the subdomain catch-all rule) with action **Send to a Worker** → `cubby`.
   - The Worker itself enforces the exact recipient allowlist (`INBOUND_EMAIL_ADDRESS`
     and valid `+tag` subaddresses) and rejects every other local part with SMTP
     `setReject(...)` before touching Postgres.
3. Configure the authorized forwarding senders secret on Worker `cubby`:

```bash
cf workers secrets update INBOUND_EMAIL_ALLOWED_SENDERS --worker cubby
```

`INBOUND_EMAIL_ALLOWED_SENDERS` accepts a comma-separated list of authorized
member forwarding addresses (synthetic example: `alice@example.com,bob@example.com`).
If a member forwards from an address different from their Cubby sign-in email,
map it explicitly with `sender=member` (synthetic example:
`alice-personal@example.net=alice@example.com,bob@example.com`).

Verification and runtime invariants:

- Before opening Postgres or waking Neon through `HYPERDRIVE_BACKGROUND`,
  `handleEmailInvocation` (`apps/web/src/server/worker/email.ts`) checks
  `message.to` against `INBOUND_EMAIL_ADDRESS`, matches `message.from` and
  `Return-Path` against `INBOUND_EMAIL_ALLOWED_SENDERS`, verifies the topmost
  `Authentication-Results` header has `spf=pass` and an aligned `dkim=pass` with
  no `dmarc=fail`, and enforces the 10 MiB raw message cap. Unconfigured,
  unauthorized, forged, or oversized messages are rejected at SMTP time with zero
  database access.
- Accepted messages are parsed with `postal-mime` (10 attachment max, 3 MiB per
  attachment, 8 MiB total attachment cap), deduplicated by deterministic
  `Message-ID` hash, stored as `Email` (`provider = "inbound"`) + `OrderMail` +
  R2-backed `OrderMailAttachment` rows owned by the matching household member
  `LedgerParty`, and preserve any `+tag` in `OrderMail.content.headers["x-cubby-inbound-tag"]`.
  Purchase-tagged forwards (`+purchase`, `+order`, `+receipt`) are admitted
  directly into the existing Mail import pipeline; untagged forwards enter
  retained mail classification.

```bash
dig +short MX cubby.nickysemenza.com
dig +short TXT cubby.nickysemenza.com
```

### Secrets and plaintext variables

Set deployed Worker secrets interactively so their values do not enter shell
history:

```bash
cf workers secrets update NAME --worker cubby
cf workers secrets list --worker cubby
```

| Name                            | Storage                        | Purpose                                                                                                                                           |
| ------------------------------- | ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `BETTER_AUTH_SECRET`            | `cubby` Worker secret          | Better Auth signing/encryption and HMAC signing for `/api/uploads` & `/api/media-grants`                                                          |
| `GOOGLE_CLIENT_SECRET`          | `cubby` Worker secret          | Google OAuth confidential credential                                                                                                              |
| `GOOGLE_CLIENT_ID`              | Checked-in Worker `vars` value | Public Google OAuth client identifier                                                                                                             |
| `APNS_KEY_ID`                   | `cubby` Worker secret          | APNs token-auth key id (Live Activities, import alerts and background result alerts)                                                              |
| `APNS_TEAM_ID`                  | `cubby` Worker secret          | Apple Developer team id that owns the APNs key                                                                                                    |
| `APNS_PRIVATE_KEY`              | `cubby` Worker secret          | APNs `.p8` PKCS8 PEM; absent = pushes recorded unsent                                                                                             |
| `AI_GATEWAY_API_KEY`            | Worker/local secret            | Cloudflare API token: authenticated REST inference, including named subscriber BYOK and paid third-party passthrough; Workers Observability reads |
| `INBOUND_EMAIL_ADDRESS`         | Checked-in Worker `vars` value | Canonical household inbound inbox address (`inbox@cubby.nickysemenza.com`)                                                                        |
| `INBOUND_EMAIL_ALLOWED_SENDERS` | `cubby` Worker secret          | Comma-separated authorized household forwarding sender addresses (with optional `sender=member` mapping) checked before waking Neon               |

OAuth client IDs, Cloudflare account IDs, resource IDs, public origins, and
Sentry DSNs are identifiers, not credentials. They may be committed. OAuth
client secrets, R2 secret keys, auth secrets, API tokens, and provider keys must
not be committed.

Photo import alert topics follow the registering build's canonical app
identity, including the separate Mac development bundle. Live Activity
registrations use the production Cubby app identity. Enable Push Notifications
on each App ID and refresh its signing profiles before validating delivery;
configuring an APNs key alone does not add the signed-client entitlement.
Delivery results apply only while the token, app identity and APNs environment
still match the registration that sent them. Correcting any of these resets
delivery state and prevents a late response from ending the corrected
registration. Alert delivery keys also include the cumulative planned photo
count, so a late response from an earlier batch cannot end a later batch in the
same phase.

Rich alert images use a Notification Service extension on iOS and macOS. Each
app identity needs its `.NotificationService` App ID and matching platform
provisioning profile. Release uses the `AppStore Cubby Notification Service iOS`
and `AppStore Cubby Notification Service macOS` profiles. The extension fetches
only the optional public thumbnail, with a bounded size and timeout; it has no
household session or push credentials. Signed hardware delivery and attachments
remain distinct from unsigned compilation and APNs acceptance.

## Google Cloud and Gmail OAuth

Project:

- Name: `cubby`
- Project ID: `cubby-481519`
- Project number: `183601884678`

The production dependency is intentionally small:

1. `gmail.googleapis.com` is enabled.
2. Google Auth Platform has an External application named `Cubby`.
3. Data Access includes
   `https://www.googleapis.com/auth/gmail.readonly`.
4. A Web application OAuth client named `Cubby production` has:
   - Authorized JavaScript origin `https://cubby.nickysemenza.com`
   - Authorized redirect URI
     `https://cubby.nickysemenza.com/api/auth/callback/google`
5. Its client ID is committed in `apps/web/cloudflare.config.ts` as
   `GOOGLE_CLIENT_ID`; its client secret is stored in the `cubby` Worker.

Enable and verify the API with `gcloud`:

```bash
gcloud services enable gmail.googleapis.com --project=cubby-481519
gcloud services list --enabled --project=cubby-481519 \
  --filter='config.name:gmail.googleapis.com' \
  --format='value(config.name)'
```

The standard `gcloud` CLI does not create general Google Auth Platform OAuth
clients. Configure the consent screen and client in the
[Google Auth Platform console](https://console.cloud.google.com/auth/overview?project=cubby-481519).
The redirect URI is exact, including scheme and absence of a trailing slash.

An External app may stay in Testing with household Google accounts listed as
test users, but Google expires Testing-mode grants after seven days, so
unattended scheduled Gmail discovery requires publishing the app to Production. A
private personal-use app may remain unverified and display Google's warning; do
not expand its audience without revisiting Google's restricted-scope
verification and data-handling requirements.

Better Auth stores the resulting per-member access and refresh tokens encrypted
in its `account` table. Cubby requests read-only Gmail access and does not store
Google passwords.

Google sign-in on the web and Apple apps uses this same OAuth client and
requires the Gmail read-only grant. It only signs in existing Cubby users:
verified Google email can link to the matching existing household account, but
Google cannot create a new user. Password login remains available and public
signup remains closed. Reconnecting Google from Settings renews Gmail consent;
disconnecting Google removes both Google login and Gmail access.

The Apple apps use `ASWebAuthenticationSession` with `/auth/native`, backed by
the server and browser-proxy exports of `@better-auth/electron` (no Electron
runtime). The `cubby-native` client uses PKCE and the `cubby://auth/callback`
scheme. Its single-use code is exchanged at `/api/auth/electron/token`; native
clients persist the signed `set-auth-token` header, never the raw token in the
JSON response. Both password and Google login use the same Keychain/session
completion. This reuses the production Google callback above; it does not
require separate iOS or macOS OAuth clients. Local and preview environments
keep password login.

### Agentic OAuth clients and Workspace MCP

Cubby calls no Google Workspace MCP server or Workspace CLI. Every Gmail read
goes to the Gmail REST API (`purchase-import/repo/gmail/client.ts`) with the
`Cubby production` client above, which stays unmarked as agentic, with its
scopes and member grants unchanged:

- Google Auth Platform's "Use this client for an AI-powered agent" setting gates
  only Google Workspace MCP servers, which reject non-agentic clients from
  November 11, 2026. Apps that only call Workspace REST APIs are not affected,
  and the setting grants no scopes
  ([Gmail release notes](https://developers.google.com/workspace/gmail/release-notes),
  [Manage OAuth clients](https://support.google.com/cloud/answer/15549257)).
- Clients left unmarked after November 12, 2026 stay non-agentic, and Google
  requires a separate client per workflow. Adopting a Workspace MCP server
  means creating a new agentic OAuth client for the agent path, never marking
  or replacing the sign-in client.
- From February 1, 2027, a tool that "is or is driven by an AI Agent, an AI
  Harness or an AI model or service employing an AI model" must use Google's MCP
  servers or the Google Workspace CLI, and an AI agent calling Workspace REST
  APIs directly is limited to Standard Tier quotas
  ([Workspace AI Tools Addendum](https://workspace.google.com/terms/ai-tools),
  [usage tiers](https://developers.google.com/workspace/guides/quota-usage-tiers),
  [Workspace Updates](https://workspaceupdates.googleblog.com/2026/11/mcp-servers-cli-standardized-usage-tiers-now-available.html)).
  The `mail` tool's live Gmail calls (`purchase-import/operations/mail-tool.ts`)
  run for the Mail import coordinator and member Claude/Codex sessions, so that
  path falls under the addendum. Scheduled Gmail discovery fetches over REST and
  classifies mail with the relevance model, so whether the "AI model or service"
  wording covers it is undecided. These pages do not say whether consumer Gmail
  accounts are covered.

## AI providers

All billed application, live-evaluation, and integration-enabled development
calls use gateway `cubby`. Production uses the Workers AI Gateway binding:
`AI.run` with an explicit gateway for Workers AI models, and
`AI.gateway("cubby").run` for managed providers. Named subscriber-credit BYOK
uses native authenticated passthrough instead; see setup below. Tools outside
Workers use explicitly authenticated REST requests. Workers AI REST calls use
the account `/ai/run` endpoint with gateway routing, metadata, caching and
timeout controls in `cf-aig-*` headers (not body options), avoiding a nested
unscoped provider call. Every REST request names the gateway explicitly: the
first authenticated request without a gateway ID recreates `default` even after
it is deleted
([manage gateways](https://developers.cloudflare.com/ai-gateway/configuration/manage-gateway/#default-gateway)).
The `AI_GATEWAY_API_KEY` environment variable authenticates the direct REST
fallback used outside Cloudflare Workers; the deployed Worker also needs it for
third-party native passthrough, and only Workers AI runs on the binding alone.

Gateway metadata has three stable dimensions: `environment` (`production`,
`ci`, or `development`), `feature`, and `operation`, with optional `entityKind`.
The outbound transport filters to that contract. Model/provider, input counts,
entity and run identifiers, document paths, chunks, revisions and prompt
versions stay in application accounting or traces rather than gateway metadata.
Cloudflare saves only the first five metadata entries per request, and a spend
rule split by a high-cardinality key gives every value its own budget
([custom metadata](https://developers.cloudflare.com/ai-gateway/observability/custom-metadata/),
[spend limits](https://developers.cloudflare.com/ai-gateway/features/spend-limits/)).
Cookbook metadata used for model pricing is read before outbound filtering. The
live-evaluation gateway peer (`apps/web/tooling/ai/live-gateway.ts`) preserves
application feature/operation attribution, sets its own environment, and always
bypasses gateway caching because the documented cache key does not include the
gateway or metadata, so shared-gateway traffic can return another environment's
cached response
([caching](https://developers.cloudflare.com/ai-gateway/features/caching/#how-the-cache-key-works)).

All environments use `cubby`; `environment` metadata separates their logs and
spend rules. The shared gateway also shares Cloudflare's Unified Billing
allowance of 200 requests per 60 seconds. The egress DO admits a rolling 180
starts/minute and at most 64 in-flight requests in the `unified` bucket,
covering Workers AI and paid managed-provider calls. The 20-request margin
leaves room for clients outside the Worker. 64 is an operating safety bound,
over twice the concurrency needed at ten-second latency, not a published
provider concurrency limit.
[AI Gateway limits](https://developers.cloudflare.com/ai-gateway/reference/limits/)
exclude BYOK from that rate limit.
[Workers AI limits](https://developers.cloudflare.com/workers-ai/platform/limits/)
publish 300 RPM for ordinary text generation and 2,000 RPM for classification;
models requiring the Paid plan instead have per-model 20 RPM standard / 50 RPM
prepaid limits. Clef is not a Paid-plan-only model. These docs publish no fixed
Workers AI concurrency ceiling. Provider 429s and `Retry-After` remain
authoritative.

The `subscriber-credit:anthropic` BYOK bucket has independent permits and
cooldowns, with no invented universal concurrency cap: Anthropic's
[limits](https://platform.claude.com/docs/en/api/rate-limits) depend on the
organization, model, requests and tokens. The ChatGPT subscription transport
bypasses AI Gateway and publishes
[plan-dependent usage limits](https://help.openai.com/en/articles/11369540-using-codex-with-your-chatgpt-plan),
not a fixed RPM/concurrency allowance; it has no local model fan-out cap and is
not charged to the unified bucket. A full unified bucket never consumes credit
capacity. Subscriber-credit 429s cool only their bucket; unified 429s keep a
shared cooldown because their provider limit scope is unknown. A spend limit can
filter by `environment`, but cannot separate the shared request allowance.

Gateways are not a security boundary: AI Gateway tokens are account-scoped, so
any `Run` token reaches every gateway and its stored BYOK keys
([authenticated gateway](https://developers.cloudflare.com/ai-gateway/configuration/authentication/)).
Dynamic routes accept only the OpenAI chat-completions shape, so Anthropic
Messages calls cannot use them
([dynamic routing](https://developers.cloudflare.com/ai-gateway/features/dynamic-routing/)).
Provider routing and model identifiers live in
`packages/shared/src/ai/models.ts`, which supplies model IDs, provider names,
capabilities, role-specific schemas and defaults for application and tooling
callers. Provider credentials and unified-billing configuration are Cloudflare
AI Gateway state; no provider key belongs in this repository. Verify that every
model in the checked-in registry is enabled in the gateway before relying on a
feature that selects it.

### Funding ladder

Every tier-routed chat call climbs the source-first ladder
that [ADR 0027](adr/0027-tier-routed-models-on-a-funding-first-ladder.md)
records and `fundedChatAttempts` implements: OpenAI API credits, Claude
subscriber credits, the ChatGPT subscription, then paid Unified Billing, each answering
with its route's model for the call's tier (`CHAT_TIER_MODELS`). A step advances
only on a funding refusal. No source has a household spend limit or member
approval; `apps/web/src/server/ai/budget.ts` reads spend per six-hour window for
the status. This page owns the provider setup and the refusal mechanics below.
Run funding pauses and resumption are in
[Durable Jobs](jobs.md#waits-and-limits).

Each source runs until its provider refuses. The status reports provider-credit
standard-cost spend by provider under billing reason `subscriber_credit`, plan
standard cost, and paid charged cost. While the ChatGPT plan Durable Object
holds a quota refusal, `beforePlanRequest` (`withPlanAvailability`) returns a
`cubby_plan_budget_reached` funding refusal without sending and the ladder
moves on; an unladdered plan call skips the plan for its paid or
subscription-required path. A Run-bound paid send first checks that its Run is
still executable (`paidRunPreflight`).

**Credit refusals are held, not retried.** When a credit response is a funding
refusal `classifyFundingRefusal` recognizes (a Console spend limit, a spent
balance), the `AI_GATEWAY_EGRESS` Durable Object records it with the raw body
until the date Anthropic names ("You will regain access on …"), else the end of
the current six-hour window. While it holds, credit admission answers at once
with a `cubby_credit_refused` 400 carrying that raw reason and makes no upstream
call, so every ladder moves on to OpenAI API credits; unified (paid) traffic is
unaffected. One credit request per window passes as a probe: success clears the
refusal, another refusal records it again. "Retry Claude credit now" (Settings →
AI funding, MCP `ai_funding.reset_funding_refusal` with `source: "credit"`)
clears it and resumes funding-paused Runs. `ai_funding_read.status` and the AI
funding card report it as `credit.state` `refused`, with `until` and `reason`.
A streamed response settles its hold when the stream ends, not when its 2xx
headers arrive: a stream that ends in a terminal funding refusal (an SSE
`error` or `response.failed` frame) records it, a clean end clears it, and an
aborted or broken stream leaves the hold as it was.

**The paid gateway balance is held the same way.** When a paid Unified Billing
response (400, 402 or 403; Workers AI bills separately and is never gated)
carries an empty-balance refusal (`classifyFundingRefusal` kind
`gateway_balance_empty`; a missing BYOK
credential is one provider's setup failure and is never recorded), the egress
object records it as `paid:gateway` with the raw body until the window end.
While it holds, paid admission answers at once with a 402 replaying that raw
body, so every paid caller pauses for funding exactly as on the gateway's own
refusal, without an upstream call; a paid success clears it. "Retry paid now"
(MCP `ai_funding.reset_funding_refusal` with `source: "paid"`) clears it. It
reads as `paid.state` `refused`.

Each source in `ai_funding_read.status` carries a server-derived `availability`
(`usable`, `blocker`, `until`) from its recorded refusal or plan connection
state. Settings shows it as one
Status chip per row (green usable, amber recovers by itself, red needs a
member), with the raw reason behind that row's Details and its recovery action
on the same row. A funding pause names its source: a paid refusal pauses the
Run with `Paid models unavailable: <why> (<raw>); retrying at <window end>`,
where `<why>` is an empty AI Gateway balance, a missing BYOK credential, or an
exhausted provider credit balance.

Setup:

1. Link the eligible Claude plan to the intended Anthropic Console organization.
2. Create a dedicated Cubby workspace with a monthly spend limit no larger than
   the included allowance, then create an API key in that workspace. Keys draw
   from the organization's shared credit balance; purchased credits and
   auto-reload can otherwise keep the key usable after promotional exhaustion.
3. In Cloudflare **AI → AI Gateway → cubby → Provider Keys**, add the Anthropic
   key with alias **subscriber-credit**. Never put it in repository files, CI,
   application environment variables or chat. Leave the **default** Anthropic
   BYOK key unset; unaliased requests must be able to use paid Unified Billing.
4. Keep Unified Billing enabled and Require provider credentials disabled for
   the final paid route. Credit requests explicitly send the named alias and
   `cf-aig-no-wholesale: true`; a missing or invalid key fails with raw setup
   diagnostics rather than silently spending paid credits.

Production paid OpenAI/Anthropic chat uses Cloudflare's dedicated
[`/ai/v1/responses`, `/ai/v1/messages`, or `/ai/v1/chat/completions` REST API](https://developers.cloudflare.com/ai-gateway/usage/rest-api/).
It preserves each provider's wire format and changes only `model` to the
explicit Cloudflare catalog id declared in `models.ts` (including dotted
Anthropic ids). The dedicated endpoints
[consult only default BYOK keys before Unified Billing](https://developers.cloudflare.com/ai-gateway/features/unified-billing/),
whereas Universal `gateway.run()` and native unaliased paid requests fail BYOK
alias resolution when non-default keys exist; keep default keys unset.

Credit uses native provider passthrough with both `cf-aig-byok-alias:
subscriber-credit` and `cf-aig-no-wholesale: true`. Explicit alias or
no-wholesale intent is never removed to select paid routing. Other provider
protocols keep native routing. Every runtime sends every
gateway request through the `AI_GATEWAY_EGRESS` Durable Object, which
preserves controls, metadata, query suffixes and streaming; there is no
binding-free path. Dedicated REST authenticates with `Authorization:
Bearer` and scopes requests with `cf-aig-gateway-id`; native passthrough uses
`cf-aig-authorization`. Both use the `AI_GATEWAY_API_KEY` Worker secret (a
Cloudflare inference token with Workers AI Read, not a provider key). Jev BYOK
uses that secret on `/ai/run` with no-wholesale through its own BYOK-only route.
Deploys do not provision or overwrite secrets or grants, and missing
authentication fails explicitly. Workers AI keeps its binding, and the live
purchase-agent harness keeps its Universal shim.

Console spend limits reset on the first of the calendar month, while
promotional credits refresh on the subscription billing cycle. A workspace cap
is therefore not an exact promotional-balance detector: an organization with
purchased credits may spend those before its cap. Console Billing owns the
actual balance and expiry; do not infer them from Cubby's usage totals.
Requests that omit gateway scoping can recreate Cloudflare's `default` gateway.

### OpenAI subscriber API credits

Link the OpenAI subscription credit benefit to the intended API organization,
then create a dedicated Cubby project key in that organization. Store it in
**AI → AI Gateway → cubby → Provider Keys → OpenAI**, alias
**subscriber-credit**. Keep the default OpenAI key unset and keep Unified
Billing for the explicit paid rung. No OpenAI key belongs in Worker secrets or
source.

OpenAI credit calls use native Gateway passthrough with the named alias and
`cf-aig-no-wholesale: true`, bypassing ChatGPT OAuth and paid admission. Only
`credit_balance_exhausted`, `insufficient_quota`, an OpenAI Cubby credit
admission refusal, or OpenAI's "no credits remaining" sentence in the provider
error message when the envelope has no code, advance to the ChatGPT plan;
invalid keys, rate limits and unknown failures remain errors. An OpenAI credit
refusal that is still the turn's terminal error pauses the Run and names the
exhausted provider credit balance. A Claude credit refusal does not park an
Anthropic-pinned Run. Credit refusals and cooldowns are isolated by provider.
OpenAI refusals without a reset date last until the six-hour window ends;
resetting API credit refusals clears both providers and permits fresh attempts.

Semantic embeddings use the same named OpenAI-credit transport through shared
egress, and on a credit refusal retry once as paid Unified Billing: `/ai/run`
on `cubby` with the model's catalog id (`openai/text-embedding-3-small`),
whose answer arrives wrapped in `result`. They keep their fixed embedding model,
and never try the ChatGPT plan. When paid refuses too, a
member's search fails with a readable error and background refresh waits for
funding with its work owed. Response caching and usage accounting apply;
credit usage records the subscriber-credit zero-charge evidence, paid usage
its standard cost, and cache hits keep their cache reason.

OpenAI applies free credits before purchased credits, and unused subscription
credits expire each billing cycle. An API key does not distinguish promotional
from purchased balances: an organization with purchased credits may keep
billing after the promotional balance is exhausted. Cubby's per-window spend
read is not a live promotional-balance meter. See
[OpenAI API credit rules](https://developers.openai.com/api/docs/guides/chatgpt-api-credits).

### Pricing and transport

AI catalog/pricing is owned by `packages/shared/src/ai/pricing.ts`; runtime
model defaults by `packages/shared/src/ai/models.ts` and feature tiers by
`apps/web/src/server/ai/policy/features.ts`. Retier only with live-eval
evidence or an explicit member choice; small ceiling-scoring evals cannot
establish parity. Pricing belongs to accounting, outside inference.
Unavailable prices stay unknown; failed calls without reported usage are
unpriced, and token evidence is not a second SDK cost estimate.

The shared transport owns request controls, response headers, Universal
gateway calls, and the choice between test peers, ChatGPT and billed gateway
calls. ChatGPT selection fails closed if that transport fails. Chat, decision,
embedding, cookbook and native recovery calls keep their protocol-specific
payloads and retry policies. Gateway cache verdicts describe upstream billing;
application `cacheStatus` describes the caller's own cache.

### Decision runner

Decision assignment, caching, request bounds and response envelopes belong to
the shared decision runner (`server/ai/decision-model.ts`).

- Independent all-or-fail decisions use `runDecisionChoices`; callers keeping
  partial answers settle choices with outcomes that carry their original typed
  work item, and the cooperative option owns the claim's yield scope. Both wait
  for every started request before returning, including when a sibling fails.
  Callers do not maintain parallel question-index arrays.
- Finite collections that must prepare evidence or perform dependent choices
  use `settleDecisionWorkItems`. It bounds preparation, releases preparation
  slots while questions wait, and submits compatible cache misses in waves. Each
  question keeps its originating input-capture context; each work item keeps
  its own usage attribution and outcome. Use a shared usage object only when
  the collection has one attribution owner. Independent branches of one item
  run through `settleDecisionBranches`, so their questions join one wave rather
  than the first branch's question dispatching while the other still prepares.
- Cache hits keep their individual keys, while owned cache misses share
  requests only within the same feature, selected model, usage context and
  embedded image content. Shared images are sent once per batch; different
  media and text-only questions stay in separate requests. Batches carry at
  most 64 independently scoped questions and stay within the runner's
  serialized text budget; larger sets split without dropping candidates.
  Waiting on another request's cache lease does not hold up owned misses. A
  wave dispatches once every participant has asked or ended, however long its
  preparation awaits; a delay-window batcher (Effect `RequestResolver`) splits
  it into separate paid requests. Decision questions, cache lookups, embedding
  misses and an item's branches all close through `Wave`
  (`server/lib/effect-runtime.ts`), which starts the calls inside the last
  reporter's own call, never interrupts one in flight, and fails only the
  questions of a request that throws or fails. Each upstream batch records
  usage once and still passes through gateway egress admission. Dependent
  decision phases wait for their required answers before starting another
  batch.
- Request serialization runs synchronously before entering the async
  transport, so the suspended frame keeps only the body and expected question
  keys. The serialized body is identical across throttled retries; response
  keys must match the complete expected set.

Mail attachments prepare their email evidence once; image provenance freezes
its roster and rejects failed decisions before publication. USDA and
ingredient-merge batches keep per-ingredient errors; UPC offer judgments share
one request context inside each lookup, while the outer UPC loop keeps quota and
rate-limit stopping behavior. Paired field audits record
`Suggestion.data.served` explicitly; list filters use that flag, ordinary field
answers are served by default, and paired publications without a boolean flag
fail. Immutable model attribution remains intact. Product identity grounding
batches source-literal questions before eligible relation questions; usage is
attributed to the literal or relation phase, while individual dimension
prompts, source literals and fingerprints stay in receipts.

Field decision prompts are measured from a Claude/Codex session over Cubby MCP,
following `.agents/skills/decision-grading`: reviewed Suggestions
(`suggestions_read.list` with `status`) are the labels, and
`ai_read.suggest_fields` with `decisionModel` replays a record through Jev or
Clef server-side. Only aggregates leave the session.

### Image analysis

Image composition and identity-scope questions share a batch before dependent
category and catalog work. Image decisions route to vision-capable Clef
independently of the text-only Jev trial. Photo identification prepares
renditions before the shared adapter checks embedded media and uses the
gateway, retry, cache and usage paths. Media limits and payloads belong to
`server/ai/decision-model.ts` and
`server/domains/image/service/image-identification.service.ts`.

Workers AI image identification has standing approval to exceed the daily
included allocation. Cubby records Clef's standard-equivalent estimate
separately from its estimate of the included and overage shares. The share
uses the Clef input tokens the `AI_GATEWAY_EGRESS` Durable Object has claimed
for the UTC day, once per usage event, and the daily 10,000-neuron allowance.
Account-wide usage outside Cubby's ledger can change the invoice.

Image descriptions claim one source at a time in funding order: OpenAI
API credit, Claude subscriber credit, ChatGPT plan, then paid Unified Billing.
Apple descriptions remain explicit evaluations. Cutouts use Apple Vision.

Image description consumers select confirmed corrections first, then the
current preferred cloud result, then the newest available source-matching
observation. A newer Apple observation does not displace a preferred cloud
description; observations for replaced image content are historical evidence
only. Both direct and batch confirmation readers require the live Image hash to
match the immutable Suggestion subject/fingerprint and its current projection.
Replaced or deleted content hides the old confirmation from current
descriptions while keeping its confirmed value, original prediction and
application receipts. Current-content display does not itself grant
cross-image propagation authority: propagated text also requires its automatic
effect receipt and typed root ownership to match the selected holder. Direct
status and batch evidence keep that ownership; web photo evidence and native
Image detail distinguish it from a direct member confirmation and expose the
source application receipt behind evidence disclosure. Native status reload
clears prior current descriptions before fetching, so a failed refresh cannot
keep an unverified confirmation. The composable classification reader shares
the content/effect proof and excludes model observations that cannot prove the
current image hash. Model job results, claims and cutout outputs remain
independent retained observations.

Identification keeps visual composition separate from identity scope. Multiple
related views, parts or life stages may support one catalog identity;
unrelated objects, documents and uncertain scenes abstain from single-identity
matching. Suggestions remain unconfirmed and never change inventory or identity
automatically. Prompt/schema revisions fence reuse; historical observations
are kept rather than rewritten. Clef classifies composition, selects a
category, shortlists bounded catalog candidates, then compares the source
rendition with at most three independently attached Product references. A
source image never matches itself by id or content hash, and a borrowed gallery
image is not independent evidence. Candidate names are hints; a search over a
truncated roster reports the truncation and is never presented as exhaustive,
and option probabilities are not calibrated confidence. Matching the same
Product does not establish that two photos show the same possession. Member
corrections take precedence; later machine evidence may flag a confirmed match
for review but cannot replace it. Reads never start inference, and retained
results for deleted targets or changed source content are filtered out. AVIF
sources wait, without consuming attempts, for the normalization job's verified
JPEG snapshot.

Execution (device parking, leases, retries, cutouts) is owned by
[Durable Jobs](jobs.md#scopes-asks-and-passes). Payload bounds: JPEG analysis reads
are bounded before buffering, description and companion normalization at
4 MiB, identification at 2 MiB. Four overlapping descriptions hold at most
16 MiB of retained rendition bytes, with additional bounded streaming,
inspection and upload copies; this is a payload bound, not a measurement of
total isolate memory. Originals remain unchanged when an oversized rendition
fails with its raw size diagnostic. Provider admission separately bounds paid
model starts, and none of these limits reserves interactive Hyperdrive
connections. Identification requests a server-only edge JPEG bounded to 1024
on both axes, because UI width rungs bound only the width and a tall portrait
can exceed the 2 MiB budget. The source and every candidate reference share
this rendition. When the edge answers 422 because it cannot decode a PNG (its
decoder rejects a damaged ancillary chunk around intact pixels), the Worker
reads the original, at most 16 MiB, and the Rust `prepare_analysis_png` streams
its rows into the same bounded JPEG. Other refused formats keep the raw edge
diagnostic.

## Observability

Run diagnostics read kernel scopes, Asks, Passes and raw stored errors through the machinery panel.
Run plan, ETA and page samples follow [kernel work](jobs.md#Wakes-and-progress).

### Error tracking and traces

The web/Workers Sentry DSN is intentionally public and defined exactly once, in
`packages/worker-tracing/src/sentry-dsn.ts`; the web client and Worker, the
dev-only Node preload, and every auxiliary Worker import it from there. The
native app uses a separate `cubby-apple` Sentry project. Authentication and
ownership for both projects remain provider-side state. Hermetic Worker tests
set `SENTRY_ENVIRONMENT=test`, which disables error delivery through the same
policy as the E2E runtime. A missing test identity otherwise defaults the
Durable Object wrapper to production with an unknown release, so those tags
alone do not establish production origin.

Cloudflare joins service-binding, JS RPC and Durable Object subrequests into one
trace, so the Run page's proxy into the purchase agent's Durable Object appears
in the request's trace in the Cloudflare dashboard. A queue delivery starts a
new trace in the consumer; `run.id` on the consumer's job span is the join key
back to the producer's job spans. Trace context never propagates to services
outside Cloudflare.

`withInvocationTrace` loads the native tracing runtime before looking up the
active invocation span, then annotates that span and creates a timing child.
Fetch handlers, queue batches, scheduled maintenance, Durable Object alarms,
purchase-agent dispatch RPCs and search-index repair Jobs use this entry
helper, so a fresh isolate needs no preceding fetch. Batch spans carry queue
name and size; individual messages keep their own run context instead of
assigning one actor or run to an entire batch. Cron spans include the trigger
and scheduled time, including maintenance-mode skips. Alarm and Job spans
identify their workload; purchase-agent alarm/RPC spans also identify the Run.
Entry annotation never ends the platform-owned span. Other code uses
`withTrace` for child operations and `annotateActiveSpan` for an already
initialized active span. Outside the Worker build these helpers run work
without tracing.

Database query spans carry `cubby.db.caller`: the nearest enclosing Start
query/mutation, Job, workflow/routine step, or HTTP route span name. The tracing
wrappers propagate the name stack through AsyncLocalStorage, including queued
client work and concurrent siblings; intervening database, list and provider
spans do not replace the semantic owner. Jobs use the execution context's kind
and selected step (`job.<kind>.<step>`) in preference to the span stack,
including when no native span is recording. Other traced work falls back to its
nearest non-database span; untraced work omits the attribute. This supplements
`db.query.text`, `db.query.parameter_count`, binding role and returned-row count for caller-level query
comparisons without exporting record identifiers or arguments. One percent of
recording promise-query spans also carry `cubby.db.response.sampled_json_bytes`,
the estimated UTF-8 JSON size of the decoded result rows. Group the sample by
caller, query and binding role for attribution. Cached and uncached responses
both contribute to application result sizes. Use Neon transfer metrics for
origin billing. Streaming queries, callbacks and connections outside the
traced pool do not contribute to this sample.

Serialization failures also emit `db-transaction` structured logs
independently of trace sampling. Each aborted attempt records `requestId` when
the Start request supplied a valid Ray ID, `boundaryId`, `rootBoundaryId`,
`rootAttempt`, `parentBoundaryId`, `callerOwned`, `caller`, `isolationLevel`,
`attempt`, `limit`, `startedAt`, `durationMs`, `boundaryDurationMs`, `phase`,
`beforeCommitKey`, `sqlState`, `retry` and `retryDelayMs`. Recovery records the
committed attempt before after-commit consumers run; those consumers cannot
enter the retry catch. Unknown raw caller-owned boundaries omit ancestor
identity instead of inventing an outer attempt. These logs carry no SQL
parameters or submitted evidence. Job publish/fail logs also keep
`publicationStartedAt` and `publicationDurationMs` when a publication was
attempted; compare those intervals and the exact refresh key with the aborted
transaction interval to find candidate competing publications. Overlap alone
cannot prove which writer replaced the tuple, and Job publication intervals
exclude business writes during handler preparation and source invalidation from
other callers. Current Job idleness does not establish whether a page published
during the failed request. Pool slot timeout `58000` is a separate diagnostic
from serialization `40001`.

Authenticated Start, workflow-stream, HTTP and MCP failures follow the
[raw diagnostic contract](agents/domain-rules.md#error-diagnostics). Only
credential-shaped values are redacted. Request-scoped reporting captures the
original exception and supplies correlation/Sentry references; a capture ID is
an attempt, not proof of ingestion, and MCP batch items keep separate
references. Operation dispatch authenticates before reading input. A session
lookup failure keeps the context stage and a generic unauthenticated message;
only input parsing and validation failures use the input stage. Authentication
failures must not be presented as invalid operation input.

Authenticated diagnostics keep complete messages, stacks, SQL and parameters,
upstream response bodies, and all distinct causes, with cycle detection rather
than arbitrary character or cause-count limits. Error classification can still
bound its search; classification limits must not truncate the displayed
evidence. Credential scrubbing also decodes JSON property names and embedded
JSON strings, including escaped quotes, before preserving their diagnostic
content. The browser distinguishes an HTTP failure from an application error:
HTTP diagnostics keep status, URL, content type, body (including an explicitly
empty body), elapsed time, and available request/Ray/Sentry references. An empty
platform response cannot supply the underlying Worker exception; do not invent
one or replace it with an application `INTERNAL_SERVER_ERROR`. Response bodies
and stacks render as inert text, and Copy details carries the same complete
evidence. Terminal query failures keep earlier retry/fallback evidence.

Web error details include Copy details, the Sentry link, and Open Workers
Observability with a copyable Ray ID when Cloudflare supplied one. The
Cloudflare link opens the dashboard, not an individual trace: the custom-span
API does not expose the active trace ID. These references also survive native
API decoding.

Source maps for `apps/web` are generated and uploaded at deploy by
`sentryTanstackStart` (`vite.config.ts`), under release `cubby@<short sha>` —
the same value the browser (`router.tsx`) and Worker (`worker-sentry.ts`) SDKs
report via `Sentry.init`/`withSentry`. No commit reaches the bundle: the plugin
does not inject the release (`release.inject: false`), and the runtimes read
`CUBBY_SOURCE_COMMIT`, `CUBBY_SOURCE_BRANCH` and `CUBBY_SOURCE_DATE` through
`getSourceRelease` (`apps/web/src/server/cf-env.ts`). Deploy uploads those as
the Worker version's secrets (`cf deploy --secrets-file`); the root document
passes the release to browser Sentry in a `cubby-release` meta tag. Identical
sources therefore build identical output at any commit, and unchanged client
assets are not re-uploaded. Unset values read as `unknown`. Client `.map` files
are deleted from the Build Output assets directory afterward so none are served
as Worker static assets. Server maps remain in the Build Output Worker bundle
for diagnostics. The build removes sourcemap entries from the native Build
Output manifest so `cf deploy --prebuilt` does not upload them again; the
combined map exceeds Cloudflare's upload limit. Map sources are rewritten to
repo-relative paths (`apps/web/src/...`, `packages/*/src/...`) so a single
Sentry GitHub code mapping (repo root -> repo root on `main`) resolves stack
frames from both the client bundle and the Worker bundle. The upload needs a
`SENTRY_AUTH_TOKEN` secret, present only in the `deploy.yaml` workflow;
PR/preview builds have no token, so the plugin injects debug IDs and deletes
client maps but skips the network upload. `SENTRY_IGNORED_ERRORS`
(`apps/web/src/lib/sentry-noise.ts`) lists known-noise messages dropped via
`ignoreErrors` before Sentry ingests them, so they never consume the free-plan
error quota.

The production Cloudflare configuration owns Workers Observability trace
persistence (1% sampling), Workers Issues, and the `cubby_telemetry` Analytics
Engine dataset (`TELEMETRY` binding). `mcp_tool_call` events and per-invocation
`db_op` Hyperdrive/SQL summaries write synchronously to `cubby_telemetry`; the
MCP usage operations query it through Cloudflare's Analytics Engine SQL API
using `AI_GATEWAY_API_KEY` and resolve user/OAuth-client labels from Postgres.
Cloudflare is the only trace destination. Sentry continues to capture errors on
web, Apple and auxiliary Workers. The web build excludes Sentry tracing and SDK
debug statements through the upstream bundler options. Error capture, raw
application diagnostics and source maps remain enabled.

Worker logs also reference the account-level `grafana-logs` destination for
Grafana Cloud Loki. `observability.redactQueryString` removes query strings
from the request URLs Cloudflare records in Worker logs and traces, so OAuth
codes and signed parameters stay out of persisted and exported telemetry; paths
remain for request attribution. Application log arguments are scrubbed by
`scrubCredentialValues`, and Sentry keeps raw error diagnostics with credential
query values redacted by `scrubSentryEvent`. The calendar-test Worker is a local test harness and does
not export test traffic. Destination credentials live in Cloudflare, not GitHub
or this repository.

## GitHub and deployment

`main` is deployed by `.github/workflows/deploy.yaml`. The `cloudflare` GitHub
Environment scopes production deployment to `main`; deployment jobs own
serialization. Store `PRODUCTION_DIRECT_DATABASE_URL` only in this environment,
not as a repository secret. Required repository or environment secrets are:

| Secret                           | Purpose                                                     |
| -------------------------------- | ----------------------------------------------------------- |
| `CLOUDFLARE_API_TOKEN`           | Deploy declared Workers and manage their bindings           |
| `PRODUCTION_DIRECT_DATABASE_URL` | Apply production migrations before deploying the web Worker |
| `CLAUDE_CODE_OAUTH_TOKEN`        | Automated Claude workflows, not application runtime         |

The Cloudflare token should be scoped to the checked-in account and only the
resource types the deployment workflow manages. Production deploys always build
before invoking `cf deploy --prebuilt --mode production`. The deploy command
tags versions with the full commit SHA and supplies the commit subject plus
Actions run URL as the message. The token remains the Cloudflare authenticated
actor; version metadata identifies the code and deployment run.

GitHub Actions is the sole production build/deployment owner. The main Worker's
Cloudflare Git build connection is disconnected: disabling production builds
alone leaves the independent preview-branch build trigger enabled. Do not
reconnect it just for attribution. WASM is restored or built through the Nx
target in Actions, which installs `wasm-pack`; there are no Cloudflare-hosted
WASM builds or preview infrastructure. Production is the only deployed
environment.

## Apple platform

The native targets use Xcode-managed signing and the associated domain
`cubby.nickysemenza.com`. The web Worker serves the Apple App Site Association
file. Purchase-import browser control additionally requires the checked-in
Apple Events entitlement and usage description; macOS grants Automation and
optional Screen Recording permission per local installation. Hosted release
setup follows [the Apple release guide](../apps/apple/README.md#testflight-releases).

## Reconstruction and drift check

For a new account or disaster recovery:

1. Restore PostgreSQL and R2 before accepting writes.
2. Recreate R2 bucket `cubby-usda-releases` and upload the active USDA release.
3. Recreate Hyperdrive, queues, Vectorize, AI Gateway/provider access, and
   observability destinations; update checked-in IDs if they changed.
4. Restore Worker and GitHub secrets through their providers.
5. Recreate Google Auth Platform configuration and rotate the Google client
   secret rather than copying it through documentation.
6. Deploy `cubby`; verify its exact source revision, that it is the only
   consumer of each of its queues (background wakes and telemetry), the
   `PURCHASE_IMPORT_RUN` agent namespace, Gateway usage, and run authenticated
   database, media, AI, Gmail, purchase-agent, and auxiliary-service smoke
   tests.
7. Reconnect native clients and regrant local macOS permissions.

Before deleting apparently unused provider state, search the repository, check
provider usage/audit logs, and confirm that it is absent from current deployed
bindings. A resource being absent from this file is evidence of drift, not by
itself authorization to delete it.

Suggestion sweep behavior belongs in [compiled entities](entities.md#product-classification-and-photos),
not the infrastructure reconstruction checklist.
