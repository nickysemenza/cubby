# Running and observing Cubby

## Choose the read

| Question                                | Start here                                                                                |
| --------------------------------------- | ----------------------------------------------------------------------------------------- |
| What needs a member decision?           | `machinery_read.needs_you`. Read the offered choices and the evidence on the record.      |
| What can an agent settle?               | `machinery_read.gaps`. Read the cause summary first.                                      |
| What is Cubby executing or waiting for? | Background Work. Inspect the Run, Pass, Ask or dirty scope behind the row.                |
| What happened to one record?            | `machinery_read.read`. Follow its source, current question, decisions and history.        |
| Did a particular write land?            | Read the operation receipt under its original Run and operation ID, then read the record. |

Use the signed-in Cubby connector for household reads and writes. List the
available playbooks and check that the expected action appears in the current
catalog. A successful sign-in alone does not establish access to a mailbox,
retailer account or private attachment. Use the source owner's session for
private evidence. Keep originals, private identifiers and checkpoint files out
of commits, diagnostics and public reports.

## Measure the work

Read the cause summary through its final cursor. A numeric count describes
one cause. The same record can have several causes. A null count means the
source did not finish; a partial response carries no total. Retry the missing
coverage later. To inspect records, pass the cause key and keep its filters and
order fixed while following its opaque cursor. Save the public codes before
changing the selection. A smaller queue after a write alone proves nothing
about which records settled.

For a backlog investigation group Background Work by owner, state, wait reason
and eligibility. Compare two reads. A future retry that moves and a source wait
with a named reopening event each have an owner. For a stationary row, trace
the producer that changed its state, who waits on it, which writer can wake it,
and whether that writer can run unattended. Repair that transition once and
verify it on synthetic inputs. Read existing rows through the normal recovery
path. Keep investigation separate from permission to change production.

## Work a cohort

For an assigned Run follow the [record work playbook](../../.agents/skills/record-work/SKILL.md).
Select one cause and keep the assignments disjoint. Use the offered writer
when the current evidence proves the result. Otherwise research the missing
fact, starting with retained evidence and the domain playbook. If a source has
yet to arrive, record the missing fact and the event that will reopen the
record. A genuine member decision goes to Needs you with its evidence and
offered choices. A recurring unsupported case belongs on the Run as one
finding. Stop starting cohorts on unchanged inputs when the last one settled
nothing and identified no new wait.

For longer sessions, save each assigned shortcode, its canonical shortcode
after redirects, evidence tried, outcome and receipt as you go. Use private
storage that survives a restart. Resume from the assignments; activity history
can locate intervening writes but only a current record read establishes the
outcome. Check each proposed write against the live basis and preserve
unrelated values. Report settled records, named waits, decisions and incomplete
coverage separately. Report actual model charges only when usage evidence is
available.

## Run and observe the service

Use [development](../development.md) for service commands,
[infrastructure](../infrastructure.md) for deployment ownership and
[CI](../ci.md) to identify the released revision. Compare the revision and
affected work before attributing a change in queue depth, latency or spend to
a deploy. [Sentry](../runbooks/sentry-triage.md) owns error triage;
[AI accounting](../runbooks/ai-cost-accounting.md) owns cost attribution.
For a database change follow the [migration procedure](../runbooks/production-migrations.md);
for live Durable Object SQLite follow the [operator procedure](../runbooks/durable-object-sql.md).
For missing stored objects use [R2 recovery](../runbooks/recover-r2-orphans.md).

For a hands-off goal, name the observable completion condition, the authorized
writes and the stops the member owns. State how to verify the outcome and
which records or costs remain unverified. The [working loop](../../AGENTS.md#working-loop)
owns delivery and review.
