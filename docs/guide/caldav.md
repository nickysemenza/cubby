# Connect Calendar

Open **Connect Calendar** from Settings or the calendar page. Both open the
same setup dialog. Create a separate Calendar app password, then enter the
server address, username, and password in Calendar.app → Add Account → Other
CalDAV Account → Manual. Use HTTPS. Passwords are displayed once; replacing or
revoking one invalidates it on every connected device.

The account exposes **Cubby Tasks**, **Cubby Completed Tasks**, and **Cubby
Meals**. Create, rename, and reschedule records in Calendar. Delete records in
Cubby, and complete or reopen Tasks in Cubby or Reminders. Creating in Completed
Tasks creates a completed Task. Task events created in Calendar need an
`X-CUBBY-TRADE` property, which Calendar.app cannot set; create Tasks in
Reminders instead. Meal times snap to the nearest household-local slot, with
ties choosing the earlier slot. All-day Meals are unslotted. Tasks become
all-day ranges. Event notes (`DESCRIPTION`) carry read-only Cubby metadata
(project, trade, status, assignee, parent task, product, and subtask counts on
Tasks; meal slot, kind, recipes, calories, cost, and macros on Meals). Client
edits to notes, locations, and alarms are discarded. Recurrence, invitations,
sharing, calendar creation, and cross-calendar moves are unsupported.

The secondary **Read-only subscriptions** section provides Everything, Meals,
and Tasks feeds. Their URL tokens are independent of the app password. These
retain the rolling subscription window; CalDAV includes all Meals and dated
Tasks. Everything does not include the in-app calendar's expenses/project spans.

## Reminders

Turn on Reminders for the same CalDAV account to add two disjoint VTODO lists
so Tasks are never double-counted in Reminders' Today, Scheduled, or All smart
lists:

- **My Cubby Reminders** shows top-level Tasks assigned to the signed-in user's
  household member that are Not started, In progress, or completed in the last
  30 days, dated or undated. Each login sees only its own list.
- **Cubby Reminders** shows unassigned top-level Tasks and top-level Tasks
  assigned to other household members under the same open + 30-day completed
  filter. Subtasks and Later or Blocked Tasks stay out.

Reminder notes (`DESCRIPTION`) render compact read-only metadata (project,
trade, In progress status, assignee on Cubby Reminders, subject product, and
subtask progress) and are searchable in Reminders. Each collection advertises an
Apple `calendar-color` so the lists stay visually distinct.

Create, rename, reschedule, check off, and reopen reminders in Reminders.
Deleting is Cubby-only. Cubby picks a new reminder's trade automatically from
its title; if classification is unavailable the Task is filed as Other and the
create still succeeds. Creating in My Cubby Reminders assigns the Task to your
member, so your Cubby login must be linked to a household member first.
Otherwise the create is refused.

A due date becomes the Task's due day. A start date before the due date becomes
a due range. Times are reduced to household-local days. Repeating reminders
are refused; edits to notes, alarms, priorities, and subtask links are
discarded.
Checking off a reminder completes the Task on the reminder's completion day,
and unchecking a Done Task reopens it as Not started. Re-saving an open
reminder leaves an In progress Task In progress and keeps its dates unchanged.
A dated, eligible Task appears in both Calendar and Reminders; edits from
either side update the same Task.

## Storage and writes

All external calendar reads, including authentication and discovery, use the
Calendar Durable Object's SQLite storage. No cache miss opens PostgreSQL. Before
a publication exists the DO returns temporary unavailability.

PostgreSQL owns Tasks and Meals. The DO owns credentials and durable resource
identities. Each placement scope (calendar events, Cubby Reminders, and My
Cubby Reminders) keeps its own identity for a record. Cubby-created resources
use shortcode-based filenames and UIDs, with `-todo` and `-my-todo` UID
suffixes for the two Reminders lists; client-created resources keep their UID
and filename. Identity mappings survive snapshot replacement, temporarily
undated Tasks, completion/reopening, and deletion. Resetting DO storage loses
client identity metadata. Every collection reports a `getctag` that changes
whenever a refresh or write publishes.

Creates and updates use the canonical entity kernel, auditing, search updates,
and normal after-commit side effects. Transactional comparison of projected
fields protects against stale edits. There are no PostgreSQL calendar metadata
tables, separate operation receipts, preallocated entity IDs, or automatic mutation replay.

A resource marker is stored before each write. Before PostgreSQL commits, it
retains the exact canonical audit receipt and record shortcode. The audit entry
and entity mutation commit together; projection refresh checks that exact receipt
before restoring the original client UID and filename and releasing the marker.
A missing receipt never authorizes mutation replay. Markers from before receipt
capture remain unresolved; a nearby audit timestamp or matching title is not
identity evidence. Conflicting durable identities remain unresolved as well.

Successful writes publish every canonical CalDAV placement of the record
directly into SQLite, atomically with its durable identity and marker removal.
They do not wait for a rebuild of unrelated collections or subscription feeds.
Dirty notifications refresh subscriptions through the existing alarm. Failures
before receipt capture release their marker: semantic changes cannot commit
before that proof is durable. An unchanged Task PUT needs no audit receipt. A
missing PostgreSQL binding or a failed dirty alarm creates no marker.

An uncertain outcome blocks only that resource (including the other placements
of the same Task and any matching UID). Reads, unrelated writes and projection refresh remain available. In Settings → Calendar state, inspect the
record in Cubby before choosing **Clear uncertain write**. Clearing only
releases the marker; it does not repeat, undo, or delete anything. An unresolved
legacy create can appear under a shortcode-based resource if its client mapping
was never saved; inspect for duplicates before creating again.

Calendar-affecting mutations notify the projection after commit. Companion image
lease renewals and releases, and push-registration teardown do not change calendar
inputs and skip that notification. Image pulls, completion and other
mutations retain conservative invalidation. Dirty notifications refresh promptly;
the daily cron is the backstop. Refresh
publishes current entity state even with uncertain markers. Failed refreshes
retain the previous complete generation. Refresh reads the full CalDAV collection
in 500-record pages and stages rendered resources in SQLite. A full refresh switches
the visible generation only after staging completes; individual writes publish
their own resource and identity atomically.
After an isolate reset, a pending dirty notification re-arms a missing or expired
alarm; new dirty notifications also repair expired wake-ups. The retry
discards partial staging and starts again. New dirty notifications that arrive
during a refresh remain pending after that generation publishes.

Read-only subscription rendering hydrates at most 100 records of each feed kind
per page under a repeatable-read snapshot, using the same calendar item values
as the interactive calendar. It skips daily summaries and appends one event at
a time to size-limited serialized documents. Each event is serialized once per
page and its text shared by every feed that publishes it (`all` repeats Meals
and Tasks), and a document releases its parts as soon as it is joined, so a
rebuild retains roughly one copy of each event plus the finished bodies. The existing rolling window and
document byte limits still apply. Refresh cannot recover uncommitted intent,
lost mappings, duplicates, or arbitrary missed after-commit side effects.

DELETE is absent from the HTTP adapter's `METHODS` policy and advertised
privileges. A future PR must add its canonical implementation and decide how
to handle clients that omit `If-Match`; there is no environment switch.

## Validation

Focused parser and canonical write tests live in the existing suites. Run
`pnpm --filter @cubby/web test:calendar` manually for the small workerd/SQLite
smoke suite. It is not appended to normal tests, hooks, or hosted CI. Verify
Calendar.app on disposable data after protocol/setup changes.
