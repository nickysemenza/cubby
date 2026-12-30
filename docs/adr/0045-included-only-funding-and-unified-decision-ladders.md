# ADR 0045: Included-only chat funding and unified decision ladders

Status: Accepted. Supersedes [ADR 0027](0027-tier-routed-models-on-a-funding-first-ladder.md).

## Context

ADR 0027 introduced tier-routed chat models on a five-rung funding ladder ending
in Cloudflare AI Gateway Unified Billing (`paid`), while leaving closed-set
decisions split across separate callers:

- Field suggestions walked a bespoke two-rung included loop
  (`gemini-decision-2` → `classifier:gpt-6-luna`) inside `fields/fill-job.ts`.
- All other text decision callers (mail triage, browser clip classification,
  fuzzy context matching, cookbook section/QA triage, semantic decisions) went
  straight to TypeSafe BYOK (`typesafe/jev`) instead of consuming included
  provider credits first.
- Vision decisions used three different patterns across callers:
  `clef-flash` → `clef-2` with a `0.65` confidence threshold for hero/cover
  checks, `classifier:gpt-6-luna` → `clef-flash` → `clef-2` for cookbook image
  triage, and direct `clef-2` for image identification. Live latency and cost
  measurements showed `clef-flash` offered neither a meaningful speed gain nor
  material savings over `clef-2`.
- Cloudflare AI Gateway Unified Billing charged a prepayment markup and risked
  draining prepaid gateway credit when Workers AI was billed through the unified
  pool rather than postpaid Workers AI (which includes 10,000 free daily
  neurons).

## Decision

Separate AI inference into four clear lanes with one owner per routing policy:

### 1. Frontier chat: included-only funding ladder (no Unified Billing)

Remove the `paid` Unified Billing rung from `AI_FUNDING_SOURCES`, gateway
request translation (`/ai/v1`), refusal tracking, and the AI funding status UI.
Configure the Cloudflare AI Gateways with `byok_only: true` and
`workers_ai_billing_mode: "postpaid"`.

Frontier chat calls (`fast`, `standard`, `quality`) walk four included sources
in order, advancing only on a classified funding refusal:

1. `openai_credit` — OpenAI API credits (BYOK `subscriber-credit`).
2. `subscriber_credit` — Claude API credits (BYOK `subscriber-credit`).
3. `subscription` — Connected ChatGPT plan (bypassing AI Gateway).
4. `google_credit` — Gemini API credits (BYOK `subscriber-credit`).

Direct single-route calls resolve to their own provider credit (or explicit
subscription on OpenAI) rather than falling back to Unified Billing. When every
eligible funding source refuses, background structured work and Runs pause via
`stopForFunding` until the next window, while missing BYOK credentials (HTTP
`400` from `byok_only: true`) classify as configuration stops rather than
funding waits.

All tier-ceiling escalation rules from ADR 0027 (`fast` first, ascending only on
missing tool call or validation failure; single-question coordinator escalation)
remain in force.

### 2. Text decisions: one shared ladder in `decision-model.ts`

Centralize closed-set text decision fallback in `decision-model.ts` using
`TEXT_DECISION_MODELS`:

1. `gemini-decision-2` (`google_credit`)
2. `classifier:gpt-6-luna` (`openai_credit`)
3. `typesafe/jev` (TypeSafe BYOK over AI Gateway)

Advance to the next rung only on a classified funding refusal, preserving
earliest funding retry, configuration-error protection when a fallback is
misconfigured, per-model response cache keys, and wave batching (refused groups
retry together in a fresh wave). Record and report the **actual answering model**
on `Answer` rows and caller provenance callbacks.

Preserve the `funding: "included"` boundary: callers restricted to included
credits (such as `field-suggestion`) walk `INCLUDED_TEXT_DECISION_MODELS`
(`gemini-decision-2` → `classifier:gpt-6-luna`) and never reach `typesafe/jev`.
Explicit `decisionModel` overrides (evaluations, replays, semantic escalation)
stay pinned. Decouple `isByokJevEndpoint` from `DECISION_MODEL` so BYOK Jev
dispatch always keys on `TYPESAFE_DECISION_MODEL`.

### 3. Vision decisions: `clef-2` only

Retire `@cf/cloudflare/clef-flash` from production routing (retaining its
declaration in `AI_MODELS` so historical `AiUsage` rows and stored `Answer`s
stay readable and priceable) and remove cookbook image triage's
`classifier:gpt-6-luna` first step. Every closed-set vision decision routes
directly to `@cf/cloudflare/clef-2` on postpaid Workers AI.

Preserve semantic (non-funding) escalation of ambiguous text decisions to
`clef-2` in cookbook text triage/QA and ingredient resolution, the `0.85` hero
early-exit threshold, and `INCLUDED_COVER_FEATURE` for `includedOnly` repair
Runs.

### 4. Postpaid Workers AI for vision, extraction, embeddings, and reranking

Cloudflare-hosted Workers AI models (`clef-2`, `clairic-flash`, `clairic`,
`embeddinggemma-2`, `bge-reranker-base`) run directly through the gateway on
postpaid Workers AI billing, sharing the account's 10,000 daily free neurons
with overage billed on the monthly Cloudflare invoice. Isolate their egress
Durable Object capacity bucket (`workers-ai`) and execution fences from third-
party credit routes so a 429 on one provider never cools down unrelated routes.

## Consequences

- Zero spend through Cloudflare AI Gateway Unified Billing; no prepaid gateway
  pool to top up or monitor for 402 stalls.
- Text decisions automatically exhaust included Google and OpenAI credits before
  touching TypeSafe BYOK, with one shared fallback implementation instead of
  per-caller loops.
- Vision classification has one predictable model (`clef-2`), removing two
  bespoke multi-rung fallback chains while keeping historical telemetry intact.
- Workers AI admission, neuron accounting, and Run execution fences remain
  enforced without coupling to Unified Billing concepts.
