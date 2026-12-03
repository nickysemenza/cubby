---
name: decision-grading
description: Measure Cubby's Jev decisions and Email relevance/import outcomes from a Claude/Codex session over Cubby MCP — grade samples, replay records through the decision model, compare before/after a prompt or option change. Use when calibrating field suggestions, Email triage, or option sets.
---

# Decision grading

Use Cubby MCP for retained originals and deployed pipeline measurement. For
prompt iteration before deployment, the local live evaluator calls the same
decision runner and API Gateway; it requires `AI_GATEWAY_API_KEY` through the
existing local-secret loader. Keep calls sequential and show sample sizes first.

## Rules

- Report aggregates only. Record ids, shortcodes, subjects, senders, bodies
  and values never enter the repository, commit messages or PR text; use
  synthetic examples when a failure needs illustrating.
- Your grade is a strong model's opinion, not ground truth. Keep independent
  grades in the session; record operational Feedback through
  `suggestions.review` only after member confirmation.
- Grade blind: read the original evidence and lock the grade before opening
  the suggestion, recorded outcome or fresh prediction.
- Read the retained original body for every Email before locking its grade.
  Header-only judgments stay provisional. If predictions were opened first,
  report the body review as retrospective rather than blind.
- Run production MCP reads sequentially; parallel effective-value reads can
  exhaust the connection pool. Show sample sizes and the inference budget before
  replay calls. Keep private worklists and originals in session memory; files
  contain aggregates and synthetic examples only.
- Keep originals immutable. Use the grading paths below for measurement;
  `purchase_import.email_reclassify` and member review/apply through `suggestions.review` change
  operational authority rather than record an independent evaluation.

## Field decisions (prompts, options)

1. Sample `suggestions_read.list` across pending, applied, rejected
   and superseded statuses with `family: "field"`. Field rows are the one family
   that keeps replaced opinions; other families delete a replaced row nobody
   decided on, so grade those from a deliberate fresh sample. Filter with
   `entity: [...]` and `field: [...]`; confidence bounds (`confidenceFrom`,
   `confidenceTo`) are fractions from 0 to 1. The default lists only what needs a
   member; pass `disposition: ["guess"]` to read below-bar guesses. Every row
   carries its runner-up value and probability.
   An independent grading model can grade a sample from its captured evidence.
   Lock the model grade before revealing acceptance or rejection. Keep model
   grades and member labels as separate evidence: automatic application is an
   outcome, member acceptance is a member label, and a member correction records
   their preferred value. Neither determines the model grade. Unknown legacy
   acceptance has no trustworthy automatic/member attribution. Keep generating
   provenance, supersession and acceptance receipts with the sampled outcome.
2. Replay: for each sampled record, call `ai_read.suggest_fields` with
   `entityId`, `targets: [field]`, `basisMode: "provided"`, captured declared
   basis fields (excluding the target value for set suggestions, preserving
   captured target entries for prune suggestions because they are the candidates), and
   `decisionModel` `typesafe/jev` (text decisions run on Jev; Clef serves only image questions).
   `suggested` skips already-resolved fields; an empty basis gives `no_signal`.
   Report allocated/ineligible targets separately rather than treating a skip
   as a model abstention.
3. Score per field: accuracy against independent grades and member
   labels separately, repeat misses (same
   wrong value as the stored rejection), mean confidence when right vs wrong,
   and how often confidence ≥ 0.85 was wrong.
4. Wrong grades use `intent: "history"`. Never send `intent: "apply"` with
   `verdict: "wrong"` and no correction from a grading session: on a field it
   is refused, and `suggestions.field_authority` `clear` empties the household's
   value.
5. Option health per field: value counts from `entity_read.list` (or
   `search`) on the entity, plus rejected `correctValue`s grouped by
   suggested → correct. Pairs that are often confused, never-used values and
   values whose meaning (`entities://catalog` / the Decisions catalog on
   `/ai`) does not distinguish them are consolidation candidates.

## Guess band

Decides whether the automatic bar (`HIGH_CONFIDENCE_PROBABILITY`) can move from
0.85 to 0.70.

1. Sample about 60 pending guesses with `disposition: ["guess"]`,
   `confidenceFrom: 0.7`, `confidenceTo: 0.85`, spread across fields.
2. Grade each blind into right, wrong, or "the field does not apply" (a grocery
   asked which plant it grows).
3. Report the three counts per field and overall. Done when the report states
   whether right is at least 90% of the sample and names the fields that fail;
   a "does not apply" cluster is a classification-policy fix, not a bar change.

## Accuracy over time

1. Read `suggestions_read.automatic_decisions` for the field family, month by
   month.
2. Per field and month, count values Cubby set, how many a person later
   corrected (a member `wrong` decision with a correction) or cleared, and the
   commonest wrong → right pairs.
3. Done when every field with ten or more automatic values has a row. Rising
   correction rates after a prompt revision name the revision.

## Lever replay

Run before any field prompt, option or policy change ships: a revision re-sets
every Cubby-held value it disagrees with, without review.

1. Take one graded sample (Guess band or Field decisions).
2. Replay it through `ai_read.suggest_fields` with `precedents: false`, then
   with precedents (the default), and with the candidate change.
3. Report accuracy and how many answers cross the 0.85 bar for each variant.
   Done when the report says whether the change raises right answers above the
   bar without raising wrong ones.

## Email relevance

1. Agree on the sample size and selection method. Select Email references
   through `entity_read.list` without reading prediction fields, and keep the
   worklist in the session. The current MCP catalog has no frozen-sample,
   blind-roster or weighted-report operation. The retained `email_accuracy`
   evaluation discriminator does not expose those operations.
2. Grade each item from `purchase_import_read.mail_read` (or the member's Gmail
   connector), using [Relevance](../../../docs/guide/terminology.md#purchase-research)
   as the label contract. Missing originals are unavailable, never guessed.
   Lock grades before opening predictions. If the member changes the label
   contract after scoring, preserve the original blind grades and report the
   policy-adjusted scores separately.
3. `purchase_import_read.mail_triage_preview` runs the deployed full classification on one
   Email: Jev followed by the configured relevance model only after uncertainty (optionally pin
   `decisionModel`). It publishes no Email changes; its diagnostic Run records
   model usage. Read `triage` separately from the final classification, and inspect
   `imageEvidence` and `usage` for image refusals, readability, bytes and costs.
   Before/after a change:
   preview the same graded sample before and after it deploys.
4. Report sample counts and rates: false negatives (related Email called
   unrelated — the costly error), false positives, uncertain rate, bounded-view
   size and which incompleteness reasons fired. Report unavailable originals,
   ambiguous grades and unpredicted coverage separately. A selected sample
   describes those cases; population estimates require known inclusion
   probabilities from a valid sampling design. Current routing fields cannot
   reconstruct historical sampling weights.
5. After grades are locked, read recorded decisions through
   `purchase_import_read.email_decisions` or the Emails list's Accuracy view.
   Keep those historical outcomes separate from fresh triage previews. Member-
   confirmed Feedback uses `purchase_import.review_email_evidence` with the recorded
   evidence `kind`, `id`, `checksum` and `intent: "history"`; a session grade or fresh preview
   alone supplies no durable handle and changes no operational state.

## Mail import outcomes

1. Read the sampled Email's retained original through `purchase_import_read.mail_read` before
   revealing its recorded outcome. Lock a session-only judgment:
   imported lines and signed total, linked lifecycle event and order/vendor targets, unrelated with reason,
   or unresolved with the missing evidence. Missing original/attachments or
   unavailable Purchase context stays unavailable; a body-only replay cannot
   establish full-context parity.
2. Read the Email's outcome history through `purchase_import_read.mail_import_outcomes`
   and retain its handle and producer in session memory. Rule and
   coordinator outcomes are separate evidence; do not attribute a rule result
   to the coordinator model. Agent producer model is null until a causal settling
   call receipt exists; latest Run-level usage cannot establish that attribution.
   Historical outcomes stay immutable after retries.
3. Before paid inference, show the sample size, chosen primary/escalation model,
   and the per-case fifteen-minute budget (runtime start plus settlement; a stale
   Worker rebuild runs once before the first case). With the member's authorization,
   pass originals and frozen outcomes through `eval:mail-replay:stdin`, using
   `MAIL_REPLAY_MODEL` and `MAIL_REPLAY_ESCALATION_MODEL` to override the
   production manifest's models (the default). Supply an array
   of `{subject, sender, receivedAt, bodyText, bodyHtml?, headers?, owner?,
   baseline}`; `baseline` follows `mailImportOutcome` in
   `packages/schemas/src/suggestion.ts`. Attribution needs the original's
   recipient evidence: `headers` is the original's header record (only the
   `mailAttributionHeaders` subset — To, Cc, From, Delivered-To, Reply-To,
   Sender and forwarding headers — is kept), and `owner` is `{name, address}`
   of the Email's member (LedgerParty name and sign-in address), seeded into
   the throwaway world. Without them own mail cannot match its recipient, so an
   `imported` baseline replays as attribution-uncertain `unresolved`. The socket
   keeps private input in memory. Each case gets a fresh throwaway database and
   the real coordinator/public writers; Gmail is unreachable. No production
   writes occur. Existing Purchases, catalog, attachments and supporting Emails
   are absent, so report that context gap before interpreting differences.
4. Repeat the same cases under the baseline and candidate model. The report
   includes parity counts, disagreement positions/fields and bounded diagnostics.
   Its versioned measurements retain token/cache counts, durations, charged cost,
   missing prices and known standard cost for all Run-scoped AI features. Compare
   only reports using the same version and cost scope; older coordinator-only
   cost baselines must be re-captured. Usage rows contain no source text or raw
   provider errors. Free-form line names and gap wording are review differences;
   synthetic disposition, total, line-cost and supported-link differences fail.
   Join those positions to the session worklist, then review only disagreements
   from the originals via authenticated MCP. Inspect `actualModels`: funding
   recovery can substitute a model. A failed case carries the Run's `failure`,
   each refused attempt's raw provider error in `failedAttempts`, and
   coordinator logs plus peer route counts in `diagnostics`. Missing stable linked-target identity is unavailable, never parity. Reason-text differences are mechanical
   disagreements, not automatically wrong decisions. Keep unserved candidate
   judgments in the session; production MCP cannot grade disposable database
   handles.
5. After member confirmation, record each served outcome's grade through
   `purchase_import.review_email_evidence` with `kind: "mail_import_outcome"`,
   the judgment `id`, `checksum`, unique `operationId`, `intent: "history"`, `verdict`, and optional `reason`/`correction`. A correction
   carries the complete outcome, including reason or imported lines/total.
   Session model opinions remain independent grades until the member confirms
   them. Outcome Feedback never applies ledger changes; use the owning domain
   operation for any requested correction. Report aggregate parity, unavailable
   cases, member grades, context gaps and funding substitutions separately.

Keep the configured production Mail import coordinator, escalating to the
standard tier ([ADR 0027](../../../docs/adr/0027-tier-routed-models-on-a-funding-first-ladder.md)),
until real held-out replay and member grading justify a change. The synthetic scripted mode checks plumbing
only; it provides no model-quality evidence.

## Before/after a change

For request packaging or concurrency comparisons, repeat identical baseline and
candidate calls to distinguish ordinary model variation from an observed change.
Score the confidence-gated values the consumer actually uses as well as raw
labels; a small unpaired disagreement count alone does not establish regression.

Measure the baseline, make the change, deploy, re-measure the same sample,
then confirm on a fresh held-out sample. Ship a prompt or option change only
when it improves the held-out numbers and the disagreements were
spot-checked with the member.

## Local prompt iteration

Run `pnpm --dir apps/web eval:mail-prompts` to compare the checked-out production
prompt with an optional full rules draft supplied as `MAIL_PROMPT_CANDIDATE_RULES`.
Without a draft it checks only the checked-out prompt. Edit the prompt locally
and rerun to iterate without deploying. Synthetic
originals pass through the real normalizer and compactor, including the request
budget. CI sets `MAIL_PROMPT_BASELINE_ONLY=1` and checks the production prompt
through Jev on manual CI dispatch only. The informational job is outside
the required merge gate; fork PRs never receive the gateway credential.

`MAIL_PROMPT_EVAL_STAGE=relevance` selects real relevance-model fallback calls;
`both` also runs the decision stage, and the default `decision` keeps the CI suite small.
Fallback reports distinguish raw model choices from completeness-guarded results.
Calls use the production feature/schema with no database usage context; this is
prompt measurement, not production execution-authorization or accounting parity.
The session input format accepts body/HTML plus up to six inline images
(`images: [{ mimeType: "image/png" | "image/jpeg" | "image/webp" | "image/gif", dataBase64: string }]`).
It does not fetch Gmail attachments. Keep original or transformed pixels in the
session-only input transport; synthetic images alone may be repository fixtures.

Read real originals via Cubby or Gmail MCP and lock session labels first. Remove
identifying headers and addresses, preserving transaction evidence. Supply the
JSON array of `{label, body, html?, subject?}` through the stdin wrapper
(`pnpm --dir apps/web eval:mail-prompts:stdin`); never put member inputs in case
files or command arguments. Use `label: "ungraded"` for diagnostic coverage when
source review is incomplete; these cases are excluded from accuracy counts and
confusion matrices. The wrapper transfers input through an ephemeral loopback socket, avoiding
environment-size limits. Input stays in process memory; logs and reports
contain aggregates. CI refuses custom member inputs. Catalog-based cost is an
estimate, not a billing receipt. Confirm a candidate on fresh held-out sources
and then deployed MCP previews before claiming population improvement.
