# Cloudflare platform architecture

Cubby runs as two Cloudflare Workers built from the same server bundle (both placed in `aws:us-west-2` near Neon): `cubby` serves the public web app, operation API, static assets, Durable Objects, cron triggers, and queue consumers; `cubby-background` runs the queue batches `cubby` hands it (`/__internal/background`) and serves MCP (`/api/mcp`) through its own route. All Durable Objects remain hosted on `cubby` (zero DO declarations or migrations on `cubby-background`), and both Workers share one binding/secrets definition in [`apps/web/cloudflare.config.ts`](../../apps/web/cloudflare.config.ts).

The `/api/mcp*` route takes precedence over the custom domain on `cubby`, so MCP never passes through `cubby`. Remove the route and `cubby` serves MCP itself. Queue batches still go through `cubby`: [placement](https://developers.cloudflare.com/workers/configuration/placement/#placement-behavior) applies only to `fetch()` handlers, so the consumer hands each batch to `cubby-background` over a service binding. Deploys always publish `cubby-background` first, then `cubby`, then upload Sentry sourcemaps (`apps/web/tooling/workerd/deploy-prebuilt.ts`).

### Shared secrets

The auth signing secret (`AUTH_SECRET`), the Cloudflare API token (`CLOUDFLARE_TOKEN`), the Google OAuth client secret (`GOOGLE_SECRET`) and the APNs credentials (`APNS_*`) live in the account's [Secrets Store](https://developers.cloudflare.com/secrets-store/), so any Cubby Worker can bind them. `src/server/store-secrets.ts` reads them once per Worker version. An isolate keeps the values it read, so deploy again after changing one. The deploy token needs **Account Secrets Store Edit** to bind them.

Local and test Workers have no Secrets Store and use plain `BETTER_AUTH_SECRET` and `AI_GATEWAY_API_KEY` values.

## Cubby system map

Open **System → Pipelines → Map** (`/system/pipelines?view=map`) to explore
the connections. Select a component to follow its neighbors. Activity shows
completed mail work over one hour and recorded AI calls over 24 hours.
The arrows show possible paths, including when no activity was recorded.

Follow a clip from Chrome or a scheduled job from CronGate. Solid arrows show
requests and data, dashed arrows show background work, and double arrows show
a request and its reply.

```mermaid
flowchart TD
  Agents["Claude Code · Codex"] <-->|MCP tools| Ops["Cubby operations"]
  Apps["Web · Apple apps · CLI"] <-->|Records| Ops
  Chrome["Chrome Capture"] <-->|Poll and report| Capture["Capture API"]
  Capture -->|Clips| Ops
  Capture <-->|Page reads| Pi["Hosted Pi"]
  Cron["CronGate"] -. Jobs .-> Queue["Background queue"]
  Queue -. Run steps .-> Pi
  Queue -. Direct jobs .-> Ops
  Pi <-->|Tools| Ops
  Ops -->|Records| DB[("Neon Postgres")]
  Ops -->|Files| R2[("R2")]
  Ops <-->|Decisions| Needs["Needs you"]
  Pi <-->|Prompts| Route["Model routing"]
  Route <-->|API calls| Gateway["AI Gateway"]
  Route <-->|Subscription| Plan["ChatGPT plan"]
  Gateway <--> Provider["Anthropic · OpenAI"]

  classDef worker fill:#f4f0ff,stroke:#8a6bd9,color:midnightblue
  classDef data fill:#f2fbf2,stroke:#4a9a4a,color:darkgreen
  classDef model fill:#fff7ed,stroke:#c2410c,color:maroon
  class Capture,Cron,Queue,Pi,Ops worker
  class DB,R2 data
  class Route,Gateway,Plan,Provider model
```

**Browser reads.** Chrome keeps the store session. It can save a receipt
directly or pick up a command for Pi through the Capture API. See the
[sequence for both paths](import-journey.md#chrome-capture-and-pi).

**Public pages.** Cubby tries HTTP first for public product and recipe pages.
[Browser Run](#browser-run-fallback-envbrowser) can render a blocked or empty
page without the signed-in Chrome session.

**Model calls.** Pi asks a model what to do next. Cubby chooses an eligible
[funding route](../adr/0027-tier-routed-models-on-a-funding-first-ladder.md)
for each request. A connected ChatGPT plan can serve a request directly.
AI Gateway forwards credit and paid requests to the selected provider.

**Record changes.** Pi uses Cubby tools to act on a model response. The
operation that owns the record checks the proposed change and writes it to
Neon. The web and Apple apps read the updated record through Cubby.

**Background work.** [CronGate](work-queue.md#crongate-direct-domain-reconciliation-and-background-jobs)
dispatches eligible jobs. Some run domain operations directly. Others start
Pi, which can run read scripts in a Dynamic Worker. A decision that requires
a member appears in [Needs you](work-queue.md#needs-you-questions-needsyouquestion).

**Evidence and storage.** [Mail, orders and bank records](import-journey.md#evidence-intake)
converge through Cubby operations. The entity kernel and repositories write
records through Hyperdrive. R2 stores files. Vectorize and AI Search hold
rebuildable indexes.

## Media uploads, R2 Event Notifications and `env.IMAGES`

Clients upload and read binary objects through Worker-signed grants backed by the native `MEDIA_BUCKET` binding rather than S3 credentials. Object creation notifications push directly onto `cubby-background` (dead-lettering exhausted messages to `cubby-background-dlq`, whose consumer alerts Sentry with non-PII envelope metadata and acknowledges them), and image vision jobs stream originals from `MEDIA_BUCKET` into `env.IMAGES` without an outbound HTTP self-fetch.

```mermaid
flowchart LR
  Client(["Web or Apple client"]) -- "1. Request upload grant" --> Ops["Operation API<br/>issue HMAC-signed grant"]
  Client -- "2. PUT /api/uploads<br/>(signed grant)" --> Upload["Worker upload handler"]
  Upload -- "stream write" --> R2[("MEDIA_BUCKET<br/>cubby/images/ · cubby/documents/")]
  Client -- "GET /api/media-grants<br/>(private docs/attachments)" --> Grant["Worker download handler"]
  Grant -- "stream read" --> R2

  R2 -- "Event Notification<br/>object-create" --> Q["Queue<br/>cubby-background"]
  Q --> Job["Image job runner<br/>describe / identify"]
  Job -- "1. Stream original" --> R2
  Job -- "2. <= 20 MB" --> Img["env.IMAGES<br/>scale-down JPEG"]
  Job -- "> 20 MB fallback" --> Edge["Edge /cdn-cgi/image"]
  Img -- "damaged PNG fallback" --> Wasm["In-process Rust/WASM<br/>PNG normalizer"]
  Img & Edge & Wasm --> R2Out[("MEDIA_BUCKET<br/>analysis input JPEG")]
  R2Out --> Vision(["Vision model<br/>via AI Gateway"])

  classDef client fill:#eef6ff,stroke:#5b8def
  classDef entry fill:#f4f0ff,stroke:#8a6bd9
  classDef store fill:#f2fbf2,stroke:#4a9a4a
  classDef platform fill:#fff7ed,stroke:#c2410c
  class Client,Vision client
  class Ops,Upload,Grant,Q,Job,Wasm entry
  class R2,R2Out store
  class Img,Edge platform
```

## Dynamic Workers (`env.LOADER`) and Browser Run (`env.BROWSER`)

### Code Mode sandbox (`env.LOADER`)

Hosted Pi executes multi-step read scripts inside an ephemeral V8 isolate loaded via `env.LOADER` with outbound networking disabled (`globalOutbound: null`). Each Run is dispatched via `BACKGROUND_QUEUE` `run_step` jobs under a `CronGateDurableObject` (`CRON_GATE`) 4-slot `mail_import` lease, and every call back to Cubby crosses a typed host callback guarded by the Run's active `dispatchEventId` generation fence in Postgres.

```mermaid
flowchart LR
  Pi["PurchaseImportRunAgent DO<br/>(driven by BACKGROUND_QUEUE run_step<br/>under CronGateDO slot + Postgres generation fence)"] -- "env.LOADER.load()<br/>globalOutbound: null<br/>CPU + subrequest + wall caps" --> Iso["Ephemeral Dynamic Worker<br/>runs agent read script"]
  Iso -- "typed callback RPC" --> Fence{"Coordinator claim /<br/>generation fence active?"}
  Fence -- "Yes" --> Tools["Read-only MCP tools<br/>+ public operations"]
  Fence -- "No" --> Abort["Reject call"]
  Tools --> Iso
  Iso -- "bounded JSON output" --> Pi

  classDef entry fill:#f4f0ff,stroke:#8a6bd9
  classDef platform fill:#fff7ed,stroke:#c2410c
  classDef reject fill:#fee2e2,stroke:#b91c1c
  class Pi,Fence,Tools entry
  class Iso platform
  class Abort reject
```

### Browser Run fallback (`env.BROWSER`)

Recipe scraping (`fetchRecipePageOrScrape`) and product page Markdown reads (`fetchPageMarkdownWithBrowserFallback`) always run a direct HTTP fetch first and invoke `env.BROWSER` Quick Actions only on bot-block statuses (`402`, `403`, `406`, `429`, `503`) or empty/JS-challenge shells. Initial URLs and final redirect URLs both pass SSRF validation (`validateExternalHttpUrl`).

```mermaid
flowchart TD
  Req["Recipe scrape or<br/>product.fetchPageMarkdown"] --> SSRF1{"validateExternalHttpUrl<br/>block private / loopback IPs"}
  SSRF1 -- "Blocked" --> Err["Reject URL"]
  SSRF1 -- "Allowed" --> Fetch["Direct HTTP fetch"]
  Fetch -- "200 + usable content" --> Out["Parse recipe HTML<br/>or return Markdown"]
  Fetch -- "402 / 403 / 406 / 429 / 503<br/>or JS challenge shell" --> BR["env.BROWSER.quickAction<br/>content | markdown"]
  BR --> SSRF2{"Re-validate<br/>meta.finalUrl"}
  SSRF2 -- "Allowed" --> Out
  SSRF2 -- "Blocked" --> Err

  classDef entry fill:#f4f0ff,stroke:#8a6bd9
  classDef platform fill:#fff7ed,stroke:#c2410c
  classDef store fill:#f2fbf2,stroke:#4a9a4a
  classDef reject fill:#fee2e2,stroke:#b91c1c
  class Req,SSRF1,Fetch,SSRF2 entry
  class BR platform
  class Out store
  class Err reject
```

## Telemetry, Agent Tracing, and MCP usage (`env.TELEMETRY`, `env.OTLP`)

See [Investigate a Worker or Durable Object memory reset](../runbooks/worker-memory.md) for checkpoint fields, Cloudflare queries and local heap profiling.

Workers Analytics Engine receives `db_op` for requests and queue invocations,
`db_job` for individual queue jobs, and `db_phase` for discovery phases.
Use `db_op` for overall totals. Jobs are a subset of those operations, and
phases are part of a job. Keep the three series separate. Weight counts and
sums by `_sample_interval`, and take maxima directly.
`pg_stat_statements` flags expensive queries (`expensive_query`) during daytime
`tracking-link-poll` runs. MCP invocations emit `mcp_tool_call`.

On `db_op` and `db_job`, `blob7` and `blob8` identify the slowest query's shape
and phase when it takes at least 250 ms. `blob6` still holds the routine flag.
The shape ID starts with a fixed verb or category such as `lock:advisory`.
Complete query shapes add an eight-digit hash based on SQL structure, with
identifiers, values, binds and comments removed. Long, incomplete and utility
statements report only the category. Use `statementShapeId(sql)` locally to
compare a template with a reported shape. Different templates can share a shape.
For a slow lock statement, compare its duration with the money lock wait log
and the job's longest connection wait (`double7`). The shape identifies what
ran. It cannot tell how much of that time PostgreSQL spent waiting.

A job emits at most one `db_phase` point per discovery phase, even across
multiple pages. It sums the durations and reported counts, keeps the highest
query and acquire waits, and uses the worst outcome. Phase points include the
scope, phase, outcome, slowest shape and release in the first five blobs.
Doubles 10–15 report candidates, changed, unchanged, skipped, pages and retries.

On `db_job`, doubles 11–14 count fields written, offered for review, kept
and skipped. For bursts, look for `field_fill_batch_enqueued` in Worker logs.
It records the producer and counts by entity for batches of ten or more jobs.
One job can handle several fields.

Doubles 15 and 16 count distinct IDs attempted per quality publication and
snapshots changed or removed after commit. A superseded attempt can leave
nothing to write, so the difference does not measure unchanged results.
The queue skips these collectors when the `TELEMETRY` binding is absent.

Hosted Pi and single-shot `pi-ai` completions export full-content OpenTelemetry
GenAI spans through `env.OTLP` to Cloudflare Agent Tracing
(`cf o11y agents traces`). These spans are independent of the 5% Workers Traces
sampling rate.

```mermaid
flowchart LR
  MCP["POST /api/mcp<br/>tool dispatch"] -- "writeDataPoint<br/>index1 = mcp_tool_call" --> AE[("Workers Analytics Engine<br/>cubby_telemetry")]
  Ops["HTTP / Queue / Cron<br/>DB operations"] -- "writeDataPoint<br/>index1 = db_op" --> AE
  Pgss["Daytime tracking-link-poll<br/>pg_stat_statements check"] -- "writeDataPoint<br/>index1 = expensive_query" --> AE
  Ops -- "logs + 5% traces" --> O11y[("Workers Observability<br/>+ Grafana sink")]
  Pi["Hosted Pi +<br/>single-shot pi-ai"] -- "env.OTLP<br/>GenAI spans" --> AgentO11y[("Cloudflare Agent Tracing<br/>cf o11y agents traces")]
  AE -- "Analytics Engine SQL API<br/>(CLOUDFLARE_TOKEN)" --> Usage["mcp.usageDashboard<br/>mcp.usageActivity"]
  Usage --> UI(["Web app<br/>/system/infra?view=usage"])

  classDef client fill:#eef6ff,stroke:#5b8def
  classDef entry fill:#f4f0ff,stroke:#8a6bd9
  classDef platform fill:#fff7ed,stroke:#c2410c
  classDef store fill:#f2fbf2,stroke:#4a9a4a
  class UI client
  class MCP,Ops,Pi,Usage entry
  class AE platform
  class O11y,AgentO11y store
```

## Search, embeddings, and document indexing (`VECTORIZE`, `DOCS_SEARCH`, `env.AI`)

Neon PostgreSQL remains the source of truth for every record, attachment, and ownership edge. Vectorize (`cubby-embeddinggemma-2-512`) and AI Search (`cubby-documents`) act as rebuildable retrieval indexes: every candidate they return is verified against live PostgreSQL rows before it is rendered or ranked.

- **Lexical search:** ⌘K, `/search` and list pages match the kind-tagged words in `SearchDocument.nameTags` and `noteTags` (`search-tags.ts`) and share one set of match tiers (`search-lexical.ts`): exact name, alias, starts-with, whole words, word starts, notes, photo captions, then typos. When `apps/web/lexical-search.json` selects `lakebase`, ⌘K reads each kind's best 100 documents from Neon's `lakebase_bm25` indexes, plus the names that hold every word whole. Pickers page through every match instead. Unset, as in local development and CI, it matches the same tags through GIN; that is also the production rollback, and it is slower for one- and two-letter queries. Lists always use GIN because they need every match.
- **Text & semantic search (`embedding.sync`):** Singleton Pass (`key: default`, batch 64, quiet-hours aware) embeds `SearchDocument` rows via `DEFAULT_EMBEDDING_MODEL` (512d) into deterministic `<entityKind>:<entityId>` vectors with compare-and-set on `(title, body, imageText)` and tombstone cleanup. Interactive search, combobox fallback, and relatedness rails (`search.similar`) rerank candidates with `DEFAULT_RERANKER_MODEL` (falling back to cosine order when unavailable).
- **Multimodal photo vectors (`photo-embedding.sync`):** Singleton Pass (`key: default`, batch 16, quiet-hours aware) embeds uploaded non-PDF `Image` renditions, including AVIF normalized through the Images binding, into distinct `photo:<imageId>` vectors (`{ entityType: "photo" }`) with compare-and-set on `(id, sha256)` and tombstone cleanup. Image identification queries `photo:<imageId>` first to jump directly to side-by-side verification, and `photo_inventory` adds a bounded visual similarity signal that cannot override exact external identifiers or explicit variant conflicts.
- **PDF document search (`DOCS_SEARCH`) & `env.AI.toMarkdown()`:** `search.documents` queries Cloudflare AI Search (`cubby-documents`, dedicated uncached `cubby-ai-search` gateway, `chunk_size: 400` / `chunk_overlap: 15`, `trigram` keyword tokenizer + OCR over `cubby/documents/**`), passing hybrid RRF (`keyword_match_mode: "or"`, `retrieval.match_threshold: 0.4`), pre-retrieval `folder` range filtering, `reranking.match_threshold: 0.02` (`DEFAULT_RERANKER_MODEL`), `cache: { enabled: true, cache_threshold: "super_strict_match" }`, and optional `contextExpansion` (⌘K sends `mode: "keyword"`: keyword-only, every word required, no reranking), then enforces the `{R2_KEY_PREFIX}/documents/` prefix and resolves live `Image` and owning entity shortcodes from PostgreSQL (returning per-hit `scoringDetails`). R2 event notifications on `cubby/documents/` trigger best-effort incremental syncs via `env.DOCS_SEARCH.jobs.create()` (backed by a 30-minute scheduled `sync_interval`). Purchase-import Gmail relevance and `mail.read` convert PDF attachments to Markdown with `env.AI.toMarkdown()`, falling back to inline PDFs when Workers AI is unavailable.

```mermaid
flowchart TB
  subgraph Storage["Source of truth (Neon PostgreSQL & R2)"]
    SD[("SearchDocument<br/>title, body, imageText, tags,<br/>embeddingTextHash, embeddedAt")]
    IMG[("Image + EntityAttachment<br/>sha256, photoVectorHash,<br/>photoEmbeddedAt")]
    R2[("R2 MEDIA_BUCKET<br/>cubby/documents/** PDFs")]
  end

  subgraph Sync["Background sync & extraction (quiet-hours aware)"]
    ES["embedding.sync Pass (key: default)<br/>batch 64 · CAS (title, body, imageText)<br/>+ tombstone delete"]
    PS["photo-embedding.sync Pass (key: default)<br/>batch 16 · 512px JPEG · CAS (id, sha256)<br/>+ tombstone delete"]
    MD["env.AI.toMarkdown()<br/>purchase-import relevance & mail.read<br/>(inline PDF fallback)"]
  end

  subgraph CF["Cloudflare AI & Search indexes"]
    EG["Workers AI via AI Gateway<br/>embedding model (512d)"]
    VZ[("Vectorize v2<br/>cubby-embeddinggemma-2-512<br/>text: &lt;entityKind&gt;:&lt;entityId&gt;<br/>photo: photo:&lt;imageId&gt;")]
    RR["Workers AI<br/>reranker model<br/>(cosine fallback)"]
    AIS[("Cloudflare AI Search<br/>cubby-documents (DOCS_SEARCH)<br/>hybrid RRF + trigram + rerank + OCR")]
  end

  subgraph Surfaces["Read surfaces (verified against live PostgreSQL)"]
    LEX(["Search / Cmd+K / Combobox<br/>Lexical tags + trigram + Vectorize ANN"])
    REL(["Relatedness rails (search.similar)<br/>Vectorize queryById"])
    DOC(["PDF Search (search.documents)<br/>prefix guard + live Image & owner"])
    VIS(["Image ID & photo_inventory<br/>photo:&lt;id&gt; ANN → live Product<br/>→ vision compare / bounded score"])
  end

  SD --> ES --> EG --> VZ
  IMG --> PS --> EG
  R2 --> AIS
  R2 -.-> MD

  SD --> LEX
  VZ -->|"&lt;kind&gt;:&lt;id&gt;"| LEX --> RR
  VZ -->|"&lt;kind&gt;:&lt;id&gt;"| REL --> RR
  AIS --> DOC
  IMG --> DOC
  VZ -->|"photo:&lt;id&gt; (entityType=photo)"| VIS
  IMG --> VIS

  classDef client fill:#eef6ff,stroke:#5b8def
  classDef entry fill:#f4f0ff,stroke:#8a6bd9
  classDef store fill:#f2fbf2,stroke:#4a9a4a
  classDef platform fill:#fff7ed,stroke:#c2410c
  class LEX,REL,DOC,VIS client
  class ES,PS entry
  class SD,IMG,R2,VZ,AIS store
  class EG,RR,MD platform
```
