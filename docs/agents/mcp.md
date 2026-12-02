# MCP server

This doc owns the MCP server: tool shape, Run-delegated writes, failures,
deadlines, exposure and playbooks. Client usage tips (shortcodes, `entity_read`
and `entity`, batching, image uploads) ship in the server's own instructions
(`apps/web/src/server/mcp/server.ts`) and the household playbooks; change them
there. The [README entity map](../../README.md#entities) says which entity holds
what.

A generated tool takes `{action, input}`. When that operation also accepts an
`action`, MCP publishes it as `operationAction` inside `input` and maps it back
before validation (`activity.resolve_run_finding` takes
`input.operationAction: "apply" | "dismiss"`). Batched items retain their own
nested `action` field. HTTP and native operation inputs keep their original
shape. The `entity` and `entity_read` kernel tools keep `{action, ...fields}`;
`entities://catalog` publishes their precise schemas. Generated tools publish a
compact schema per action; `describe` with `input.actions` returns the selected
actions' full input/output JSON Schema, and the server validates each request
against the action's full Zod schema. A contract group with reads and writes
publishes two tools, `<group>_read` and `<group>`; `describe` of an action
that lives on the other one names its tool. Every input object refuses undeclared
keys at any depth (`strictSchema` in `tools/tool-registration.ts`); an explicit
catchall (`z.looseObject`) stays open, and a discriminated union keeps its
per-variant issues. A read's top-level list of scalars (filters, `fields`)
also takes one value, published as `T | T[]` and wrapped before any schema
parses it; entity list `filters.ids` does the same.

## Paged reads

Every MCP read that pages takes `cursor` (opaque) and `pageSize`, and returns
`pageSize`, `nextCursor` (null on the last page), `totalCount` when the member
counts, and `truncated` when the page is incomplete. No MCP input publishes
`pageIndex`, `offset`, `limit` or `page`. Member contracts keep their own
paging (pageIndex/pageSize, offset/limit, a keyset or numeric cursor, or a
first-N limit); `server/mcp/tools/list-page.ts` reads it from the member's
input fields, publishes the cursor fields in its place with the member's
page-size bounds and default, and translates each call. A cursor encodes an
absolute row offset, or a member keyset cursor plus the rows of that page
already returned, and a digest of the read's other inputs except `fields` and
`resultDetail`; a cursor sent with different filters, sort or scope is refused
as invalid input on `cursor`. An output whose rows are not under `items` names its array
with `page.items` in `contracts/mcp-tools.ts`; compilation fails otherwise.

Each paged read accepts `fields` (dot paths, `id` always kept, unknown fields
refused with the closest keys) and `resultDetail`: compact by default (scalar
fields and nested objects reduced to their scalars, without child collections
or image payloads) or `full`. A read whose rows are their child collections
(`run_read.transcript` message parts) declares `page.fullRows` and defaults to
`full`. `entity_read` keeps its own entity selection
(`summary` default, `compact`, `full`, `fields`) from
`server/mcp/entity-field-selection.ts`, which owns both selections. A page
whose serialized response exceeds `MCP_PAGE_MAX_BYTES` ends at the longest
prefix that fits, at least one row, with `truncated: true` and a `nextCursor`
for the next row. Rows that depend on each other (`entity_graph_read.graph`
nodes and edges) declare `page.refetch`: the page is the member's whole result,
never cut to `pageSize`, read again at half the page size when oversized, and
continued only while a branch reports a `nextOffset`.

## Field and model work

`machinery_read.read` reads the record's gaps, Answers and Decisions. Its field
scope is selected with `field`. `machinery.decide` records the actions offered
by a gap or an assignment, veto or release on the record's own field.
`suggestions_read.list` presents undecided field and connection gaps;
`suggestions.review` records their Decisions.
A Member session ([ADR 0031](../adr/0031-member-sessions-answer-record-gaps.md))
calls `machinery_read.gaps` without a cause for counts by source or reconciler,
gap kind and work class. Follow `nextCursor` with the same filters to collect
all causes. A cause with unavailable coverage has `count: null` and its own
`partialReason`. The overlapping `totalCount` is present only when the full
summary fits in one complete response. Pass a returned key as `cause`, then
follow that page's `nextCursor` within the cause. The
`valuable` and `oldest` orders apply within the cause. Rows name failing
checks, fields and Cubby's queued or unknown field Asks. Partial reads report
coverage and omit totals. `suggestions_read.research_basis` returns a field's research token (the hash
of its stored basis without the field itself, and the exact `field-suggestion`
Asks Cubby owes for it) and whether another record's value decides it
(`effectiveSourceSql`). `suggestions.research` takes that token and, in one
household transaction, refuses an inherited value or a changed basis, appends
the session's sourced `notes` once (a retry finds them appended), and records a
`field-research` Answer for the resulting question: model named by the session,
no cost, executor `member-session:<client>`. A lapsed research claim is
released without spending an attempt; `in_progress` means a live lease. The
reconciler reads the Answer before the decision model, skips it when the
field's effective source is another record at apply time, and applies it under
ADR 0028's rules, so it is Cubby's value and never an assignment. The same
transaction abandons exactly the Asks the token names that are still owed,
through the ask-outcome decision; a replay completes that set. Authenticated Member sessions and the Pi can record research. A Pi write requires a current claim and records its model as executor. A decided field or connection is
read from Decisions, and a paid model result is read from Answer. A field Sweep
is a Run, and its AskScope requester links carry that Run even when an Answer
is replayed. Funding refusal leaves an Ask queued with cause `funding`.
An unknown sent call requires an explicit outcome decision before another send.

## Runs and Burn-down

A routine `agent_work` Run claims up to 20 records with a shared cause. Delegated mutations use the Run's signed model identity, dispatch generation and current record leases. A field Answer records that model. Completion requires an outcome for that record in the same Run and a fresh read of its outstanding work.

For `maintenance.clear_uncertain_write`, a Pi cohort can confirm a retained CalDAV task or meal marker only after the calendar owner verifies its exact database commit receipt and publishes the matching calendar identity. An unreadable outcome waits for feed or receipt publication. A member owns recovery when the original write cannot be verified.

Authenticated sessions can send an `Idempotency-Key` header on HTTP or MCP writes. A session receipt groups the operation, input fingerprint, executor and returned result. Batch items have separate receipts. A changed request with an existing key is refused. An unfinished external effect requires readback.

Run-delegated mutations execute permitted writes without a separate approval.
Reuse an operation ID only with the identical tool and arguments: a completed
operation returns its saved result even after its Run stops. New writes remain
fenced by the Run's current state. A delegated write that requires `_runExecution`
and omits it returns `BAD_REQUEST` / `INVALID_INPUT` at the input stage, with
validation issues naming the invalid arguments. Correct the envelope and retry the call.

Runs are started by Mail discovery (scheduled, or `run.discover_mail` on the
member's instruction), photo uploads and a member's own
`purchase_import.prepare`; nothing else on MCP starts research
([ADR 0010](../adr/0010-mail-import-unattended-burn-down-interactive.md)).
`run_read.work_snapshot` reads one Run. An owned `mail_discovery` Run includes
`mailDiscovery`: its frozen mailbox scope, persisted Workflow checkpoint,
current mailbox coverage, recorded AI-call usage/retries and failure diagnostics.
Current mailbox coverage can advance after that Run; the Workflow checkpoint
belongs to that Run. Unpriced calls remain counted. Missing checkpoint/coverage
stays null. Query lists are summarized (counts plus the first or next pending
queries) and an in-flight page reads as message/event counts, so a status read
stays bounded however many searches a mailbox has. `run_read.mail_import` reads each connected mailbox's Mail import
switch and search progress; `ai_funding_read.status` reads household-wide
frontier AI funding (the window's Claude credit, including a recorded
Anthropic refusal, paid budget and ChatGPT plan). These reads never
load or resume a Workflow. Discovery has no coordinator conversation, so its owned
`run_read.transcript` returns `absent`; that is not evidence it never ran.
`run.lifecycle` runs every Run control
(cancel, retry, restart, approve, reject and the rest). File-import cancellation
does not require an agent session and retains already committed imports.
Abandoned non-agent imports fail under the existing inactivity policy; live
activity prevents expiry and late writes cannot revive terminal Runs. Review and spending
decisions are reachable on MCP too
(`run.set_mail_import`, `run.discover_mail`, `run.commit_prepared`,
`ai_funding.set_budget`, `ai_funding.reset_funding_refusal`,
`activity.resolve_run_finding`, `run.approve_groups`,
suggestion review (product merges included): `suggestions.review`, or with
`items` for per-item results). An agent calls one only
on the member's explicit instruction. An exact-checksum member-selected Email
import using the declared coordinator models or its member-controlled retry is
foreground work outside the AI budget. Explicit member selections of Vendor
order Emails use the same policy within the existing selection limit. Other
frontier chat-model calls draw from the household AI budget, a stopgap safety
net ([import journey](../guide/import-journey.md)).
The Pi and authenticated Member sessions use the generated household catalog. A Pi mutation must fit the current Run claim under its signed generation. The dispatcher reserves funding changes, resuming stopped work, member hold answers, data deletion and irreversible external effects for the member. A verified browser cookie or signed native session bearer identifies the human member. API-key and OAuth session Decisions record the session as their agent. Scheduled Worker operations record the system as their actor. A coordinator Decision records the Pi model.

Burn-down works the Research queue (`research-queue` saved views) with the
caller's own browser; research is retained in ordinary `notes` inside entity
mutation `data`, with no separate citation input. Read and resolve retained
Email with `purchase_import_read.mail_read` and `purchase_import.mail_resolve`; recover a missing original
with `purchase_import.mail_search`. The retained read's `acceptedSourceOrders` provides owned
source-order handles, exact source identities and deleted-target status for
reviewed reconciliation. Lifecycle-only links supply no accepted-order handle;
reading one neither promotes an unknown original nor authorizes its repair.
A member's search queues normal classification with each new retained original,
excluding Spam and Trash. Pending results remain uncertain; the classifier Run
owns model usage, funding pauses and resume. Search in an import Run uses its
classifier directly. The automatic import switch gates unattended import, not
classification. Use `purchase_import.mail_resolve` for a source-backed review. Change identifier slots with `entity.update` collection
patches on `externalIds` (`{op: "add"|"replace"|"remove", key, value?, expect?}`).
Record "searched, not available" with `data_exception.set_exception`.

Photo MCP identifiers follow the same entity boundary: `runId`, `productId`
and photo `id` values are canonical shortcodes. The one
`run.reject_candidate` `operationId` is a caller-generated retry key, not
an entity reference. Its owning `rejectCandidate` declaration in
`apps/web/src/contracts/photo-import.contract.ts` describes that protocol;
`rejectPhotoProductCandidate` scopes it to each photo's Suggestion review.
Reuse the key only for the identical rejection, not a different decision.

`run_read.run_context` serves the bounded per-photo text assembled by
`photo-import/operations/photo-import.server.ts:runContext`. Its
`photoRunContextImage` schema must match that summary: it does not expose the
richer web/native `photoRunImage.descriptionEvidence`. The Image shortcode
remains the public reference; retained `AiAnalysis` rows are not addressable
entities or new MCP identifier exceptions.

## Failures and timeouts

Published input schemas keep an object root and share repeated nested fields
through `$defs` JSON Pointer references, including small constrained workflow fields. Measure the
whole catalog when tuning sharing: reference overhead can exceed the saving,
and validation plus model-facing descriptions must survive.
Generated presence and Match-all descriptions state their shared operation;
the parameter key and entity metadata name the field. Schema sharing preserves repeated descriptions in annotation-only `allOf` branches,
accounts for reference and definition overhead, and inlines definitions left with
a single reference after an enclosing schema is shared. The coordinator consumes the same compact schemas as other sessions.
Any change to a tool's input schema or its `.describe`
text, including a shared Zod schema a tool imports, runs
`pnpm test:postgres src/server/mcp/catalog.integration.test.ts` and the
`mcp-contract` project before push: the budget and uuid-boundary checks live
there, not in typecheck. When a change exceeds the catalog size budget,
reduce repeated schema text without dropping validation or raising the budget.
A retained historical original with a matching printed order ID and total can
disagree with recorded Expenses. An exact-line association refusal can return a
finding ID. The member can keep the recorded lines or select Expense bindings
and preview a replacement from the Purchase's Work row. Reading or keeping the
proposal preserves the accepted ledger and original. Approval rechecks the
source bytes, association, Expenses and settlement before promoting the
preparation and applying the reviewed replacement in one transaction.
Independent originals with matching line discrepancies share the decision.
Keeping recorded lines survives changes to classifications and allocations.
Refreshing Purchase findings rechecks each retained preparation and retires
resolved discrepancies.

Ordinary source-order reconciliation preparation belongs to the mutating `purchase_import`
tool because it persists the reviewed fingerprint and may promote a validated
historical observation; it changes no ledger or stock.

Every action runs through the shared operation runner
(`executeOperation`), like a browser or native call: an operation action is
dispatched by its id (`dispatchOperation`), and an entity-kernel verb
runs as an ad hoc runner operation named by its tool action (`entity.create`).
The runner owns read policy (strong), the per-principal deadline, the Apple
write gate, calendar dirty marks and the freshness write. The adapter
(`apps/web/src/server/mcp/tools/tool-registration.ts`) owns tool grouping,
published schemas, output projections, the error shape and the purchase-agent
protocol. The runner validates a member's own output before a projection slims
it.

A tool failure is an `isError` result with an envelope containing `code`,
`reason`, `message`, `issues` (paths and messages), `next`, and `requestId`
when available. Cause messages and SQLSTATE remain visible; stacks and schemas
do not. A validation failure's `message` names at most three issue paths and
leaves the detail in `issues`. A refused input's `next` says to correct it
from `issues`; on a compact tool it names `describe` with that action. A
runner failure is not normalized or reported a second time.

Every MCP principal carries a wall-clock budget (`MCP_TOOL_DEADLINE_MS` in
`apps/web/src/server/http/authenticate.ts`): 18 s for reads, 45 s
for reads that declare `modelBacked` (the decision model's 30 s retry budget plus database
work), and 230 s for writes. Authentication and the runner share
[`ai/policy/decision-deadline.ts`](../../apps/web/src/server/ai/policy/decision-deadline.ts),
keeping deadline reads independent of AI execution initialization.
An action that can wait on the decision model or another model
declares `modelBacked: true` on its contract member; today
those are `entity_read.preview`, `ai_read.suggest_fields`,
`entity_graph.discover` and `purchase_import_read.mail_triage_preview`. The
runner applies the budget to one call. A composite unit (an operation batch,
or a delegated write's transaction) spends one budget around all its inner
calls (`withinCompositeBudget`), which run unbudgeted: a deadline never answers
from inside a transaction. Past its budget the call answers
`MCP_TOOL_DEADLINE_EXCEEDED` with the elapsed time, request id, and Sentry event id, logs a
warning, reports to Sentry, and records a possible write for a mutation. The
deadline aborts the call's `signal`, which
stops AI and upstream fetches but not Postgres queries or kernel verbs. Work
that settles after the answer is not reported again; a write records freshness
again when it ends. Narrow a timed-out read. A timed-out
write may still have committed: re-read the affected records before retrying.
A database checkout that expires before its statement starts returns
`SERVICE_UNAVAILABLE / DATABASE_CONNECTION_TIMEOUT`. Retry with the same
operation ID. A Member session's Sweep Run and completed operation receipt
commit together, so repeating that key returns the same Run.
An operation batch stops starting items once less than the smaller of 30 s and
a quarter of its budget (or twice its slowest item) remains, answering normally with those items as
`not_started` (`summary.notStarted`); resubmit only those.

The HTTP ingress (`apps/web/src/server/mcp/http-handler.ts`) authenticates
through `authenticate(request, MCP_AUTH)` from headers before it reads any
body, and hands the resulting principal (actor, delegation, budget) to every
tool call. It then reads the body once under the SDK's
4 MiB limit; a larger body is refused with JSON-RPC `-32600` (HTTP 413) without
being buffered. A throw that escapes the SDK, including a failed body read,
answers a JSON-RPC `-32603` error that echoes the request id and names the tool
and action, the cause, the elapsed time, the Cubby request id, and the Sentry event id when one was captured, with
write-retry guidance for writes. The message and `error.data` are scrubbed of
credential-shaped values. A Worker killed by a platform limit (a synchronous
CPU loop, memory) still sends no body; the connector shows that only as
"Invalid content from server". Find it in Cloudflare observability by time,
then narrow or speed up the call.

## Exposure

Every query and mutation resolves one `exposure`, either from its member or the
contract default. `capability` means supported household work and is available
to MCP; `view` means a client-facing read model/helper and stays off MCP;
`internal` means transport, auth, or protocol plumbing and stays off MCP.
Subscriptions are exempt. `pnpm generate` fails if an operation has no exposure
or a capability lacks its agent-facing `description`.

Capability actions and their snake_case member names are generated into MCP
tools. A contract's `mcpToolGroup` groups its actions; otherwise its domain name
is converted to snake_case. MCP clients approve per tool, so a tool never mixes
queries and mutations: a group with both splits into `<base>_read` for its
reads and the group name (or `<base>` for a `<base>_read` group) for its
writes, and the split tool inherits the group's description. Every action runs
through the shared runner by operation id. `contracts/mcp-tools.ts` contains
only entity-kernel actions, optional per-operation MCP shaping, and tool
descriptions. Destructive,
open-world and model-backed behavior hints live on the contract member.

A write's review handle (suggestion id, fingerprint, event id, finding id) must
be produced by a capability read; when the producer cannot be exposed, defer
the write too. A person's review or approval remains a member decision and must
require an authenticated member acting on the offered choice.

## Playbooks

The household skills in `PLAYBOOK_SKILLS` (`apps/web/generator/playbooks.ts`)
ship with the Worker so every connected client follows the deployed rules:
the read-only `playbook` tool (`list`, `get`, `read`) and one
`skill://<name>/<path>` resource per file. The generator bundles each skill's
Markdown plus every repository Markdown file it links to, rewrites served
links to repository paths and other links to public GitHub URLs, and fails on
a link that does not resolve. Engineering skills stay repository-only. Every
linked document ships whole in the Worker, so a household skill links a large
doc only for a section it needs, and states a short contract inline instead.

The repository is also a Claude plugin marketplace
(`.claude-plugin/marketplace.json` → `plugins/cubby`). Its skills are pointer
stubs that call `playbook.get`, so they change only when a playbook's name or
description does. Regenerate and commit them with
`pnpm --dir apps/web generate:claude-plugin` in the same change as that metadata;
ordinary generation leaves these committed stubs alone. `claude-plugin.test.ts`
detects drift. The plugin declares no MCP server:
each member adds the Cubby connector once. A member adds the marketplace in
claude.ai under Customize › Plugins › Add marketplace (`nickysemenza/cubby`)
with Sync automatically on; claude.ai plugins sync into Claude Code.
