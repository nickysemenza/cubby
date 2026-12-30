# Production migrations

Merging to `main` deploys production. The Deploy workflow applies every pending
committed migration in `apps/web/drizzle/`, then deploys the already-built
Worker. A migration failure stops the deployment. The runner uses only
`PRODUCTION_DIRECT_DATABASE_URL`; it never falls back to `DATABASE_URL`.

Do not run production migrations by hand while a Deploy run is queued or
running; Actions serialization does not cover operator shells.

A manual `pnpm deploy:prod` does not apply migrations; run
`pnpm --filter @cubby/web db:migrate --target=production` first if any are
pending.

## Non-graceful deployment (default)

Ship one preserving migration with the matching Worker and clients in one PR.
Merging applies the migration and deploys the code. Downtime is acceptable: old
web, native, MCP, cron and queue requests may fail during or after the switch.
No writer hold, maintenance window, rehearsal, compatibility rollout, timed wait
or feature-specific release procedure is required.

Preservation is still required:

- Transform existing rows in the same migration that changes their shape.
- Lock every copy source and destination against writes before reading them,
  hold those locks through the copy and drop, and refuse a contraction unless
  all retained content has a verified destination.
- Preserve source data, money, member decisions and unfinished paid or
  member-requested work. Queued work whose only durable copy is a queue message
  needs a destination before its consumer changes.
- Cover the migration with synthetic predecessor data before merge
  (`apps/web/tooling/db/*-migration.integration.test.ts`).
- After release, read back the transformed data and schema, and check that
  ordinary household writes work. A temporary failure during the switch does
  not justify skipping the read-back.

Derived data needs no migration-time backfill. Temporary
stale badges do not justify a staged deployment.

## Staged destructive migration (rare)

Use this only when a destructive step must wait until the Worker that stops
reading and writing the retired shape is deployed, and a combined
migration-plus-deploy would lose data. One operator owns the whole sequence,
including Actions and local applications.

1. Set the `cloudflare` GitHub Environment variable
   `PRODUCTION_MIGRATION_THROUGH` to the exact last compatible migration folder
   name. If no new migration is safe before deploy, use the last applied one.
   Actions passes it to the runner as the inclusive `--through` boundary.
2. Merge the PR. Actions applies migrations through the boundary and deploys the
   Worker. Admit no other `main` merge or Deploy retry until the sequence ends:
   a revision that lacks the new migration folder fails closed.
3. Apply the destructive migration from the matching checkout:

   ```sh
   pnpm --filter @cubby/web db:migrate --target=production --through=EXACT_FOLDER_NAME
   ```

4. Read back the data and schema, then delete `PRODUCTION_MIGRATION_THROUGH` in
   the same task.

`--through` takes the complete timestamped folder name and is inclusive: every
pending predecessor runs and no later entry runs. Unknown folder names and
unknown, duplicate or changed-hash receipts refuse before any SQL. A database
already beyond the requested boundary refuses without mutation, and so does a
boundary behind the applied database. The runner never rolls back applied
migrations and has no dry-run mode. Omitting `--through` applies every pending
migration.

A boundary does not prove which SQL is compatible with the deployed code; the
operator reviews it. Never infer compatibility from a migration's name or SQL
keywords.

## Locks

The runner applies every pending migration in one transaction with a 30-second
lock timeout, inserting each journal receipt inside it. Requests that touch a
table the chain locks wait behind the runner until it commits. Before the first
statement it locks existing tables in sorted order. It takes `ACCESS EXCLUSIVE` on every table
the pending chain names in an unqualified `LOCK TABLE`, `ALTER TABLE`, `DROP TABLE`,
`TRUNCATE`, `DROP TRIGGER` or `REFERENCES`, on the table of
each early index drop, on the referenced table of each constraint it drops, and on
the foreign-key partners of each table it drops (`lockPendingTables` in
`tooling/db/db-migrate.ts`). An explicit `LOCK TABLE ... IN SHARE MODE` takes
`SHARE` on source tables that the chain only reads. Index creation takes
`SHARE`. Trigger creation takes `SHARE ROW EXCLUSIVE`. Use
`LOCK TABLE ... IN SHARE ROW EXCLUSIVE MODE` for data changes that need
to keep concurrent writers out while allowing readers. If another statement
requires `ACCESS EXCLUSIVE` on the same table, the runner takes that mode up
front. An explicitly deferred index drop takes its exclusive lock just before
commit. A migration that only
reads a table it needs stable names it in `LOCK TABLE`; the runner cannot see
tables touched only through dynamic SQL. A wide copy holds these locks for many
minutes; the runner enforces a finite 20-minute monotonic budget via PostgreSQL
`statement_timeout` and `transaction_timeout` (within the Deploy job's
25-minute timeout) so direct CLI invocations fail closed and roll back cleanly
as well. Between pending migrations, the runner flushes only unambiguous
`DEFERRABLE INITIALLY DEFERRED` constraints by qualified name and restores them
to `DEFERRED` immediately, preventing SQLSTATE `55006` before later DDL without
leaking `IMMEDIATE` mode into subsequent migrations.

The runner retries the whole transaction on deadlock (`40P01`) or lock timeout
(`55P03`), up to six attempts 15 seconds apart; each attempt rolls back every
pending migration and receipt. Any other error, or a sixth failure, stops the
Deploy with nothing applied. During the pending chain a second connection samples
the waiting backend’s blockers every five seconds. On contention the runner logs
the last observed blocker PIDs, states, transaction ages, query prefixes,
waited-on relations and sample time before retrying.

The up-front lock set is wide and the running Worker's queue traffic touches it
continuously. The runner waits for in-flight statements instead of needing an
idle moment; a transaction that stays open longer than the timeout still fails
the attempt.

## Migration runner markers

The runner removes `CONCURRENTLY` from every statement, so indexes are built
and dropped inside the transaction. It ignores
`-- cubby:transaction-per-statement`; such a migration commits with the rest of
the run.

- `-- cubby:repeat-batch` repeats a statement whose result is
  `{ remaining: boolean }` until it reports none remaining, inside the same
  transaction.
- `-- cubby:outside-transaction` marks an index build or drop. Before running
  the statement in the transaction, the runner drops any invalid index the
  statement names, left by an interrupted concurrent build.
- `-- cubby:late-index-drop` marks a single `DROP INDEX` statement. The runner
  applies these drops together in sorted order at the end of the same
  transaction. Hold the table's `SHARE ROW EXCLUSIVE` lock during the copy
  and install the replacement integrity rule before the late drop.

The same migration name and hash checks and deployment serialization apply.

## Contraction markers

Deploy applies migrations before the new Worker serves, so the old Worker and
older native clients briefly read the new schema. Every statement in a new
migration that drops or renames a public table or column, or moves a table out
of `public`, needs `-- cubby:contract <reason>` in the comment lines directly
above it. The reason names why no deployed reader still needs the shape: the
last reader shipped earlier, the non-graceful default accepts the failure, or a
staged sequence covers it. Tables the same migration creates are exempt.

`apps/web/tooling/checks/migration-contraction.ts` enforces this in the
`scripts` Vitest project; run it directly with
`node apps/web/tooling/checks/migration-contraction.ts`. It records the
author's review and infers no compatibility.

## Foreign-key indexes

Check foreign-key indexes before applying SQL that deletes or rekeys many rows.
An index restricted to live rows cannot support checks against every referring
row; for example, `SearchDocument`'s live-row identity index does not cover
tombstones. The operator may create a temporary full index before the
transaction, drop it after the preservation read-back, and confirm the schema
matches the committed journal. Never overlap this with an Actions deploy.

## Money unit changes

When a monetary column changes units, give the physical minor-unit column a new
name. Keeping a numeric predecessor column name can silently accept an old
Worker's whole-dollar value as cents. Old writers must fail at the database
boundary; downtime does not authorize wrong-unit writes. Keep client
dollar-number fields at the checked output boundary, compare every converted row
by ID, and verify a predecessor write refuses after deployment.

## Archive schema

Preimages that a migration must retain move to the `archive` schema with their
foreign keys, triggers and nonessential indexes removed. `db:check` covers only
`public`. Archived money preimages are retained evidence; drop one only on the
owner's request.

## Dropping a table or deleting retained rows

A table or column whose hand trace shows no member facts, money, evidence,
decisions or unfinished paid or member-requested work may be dropped without an
archive or snapshot, in the same change that removes its last reader and writer
([ADR 0025](../adr/0025-radical-simplification-of-background-work.md) decision
10). Old requests may fail during deployment. An authoritative table replaced by
a reshape carries its data through the migration and keeps its preimage in the
[archive schema](#archive-schema).

## Search tags and their indexes

`SearchDocument` keeps its search words in `nameTags` and `noteTags`. After each
deploy, `db:migrate --target=production --after-deploy` recomputes them for
every live document and writes the ones that differ, then builds any missing or
invalid tag index with `CREATE INDEX CONCURRENTLY`. A Worker from before the
columns can leave tags empty or out of date, so this runs until no such Worker
can serve. Rerun the command after an interruption.

Two of the indexes use `lakebase_bm25` from the `lakebase_text` extension, which
only Neon ships. They are absent from `schema.ts`, local databases and CI, and
`db:check` ignores them. Keep one `lakebase_bm25` index per column: a second one
makes ranked queries fail.

A ranked query names its index, so it fails if that index is missing. While
`apps/web/lexical-search.json` selects `lakebase`, every production
`db:migrate` ends by checking that the extension, all four indexes and every live
document's tags are there, and stops the deploy before any Worker ships if not.
Run the `--after-deploy` command above, then deploy again. `pnpm deploy:prod`
does not run `db:migrate`, so it skips the check. Local databases and CI are
never the production target and rank without Lakebase.

If ranking misbehaves, set `index` to `null` in that file and deploy. Search then
matches the same tags without Lakebase; nothing in the database needs to change.

### Rolling back to the release before tag search

The release that first stored tags still searches `searchVector` and
`namePrefixVector`. The next one stopped updating `namePrefixVector`, so after a
rollback edited documents would match their old aliases. Clear the column for
documents saved since; that release checks a document directly while it is empty
and fills it again on the next save:

```sql
UPDATE "SearchDocument" SET "namePrefixVector" = NULL
WHERE "namePrefixVector" IS NOT NULL AND "updatedAt" >= '<time of the first tag search deploy>';
```

### Dropping `namePrefixVector`

Merge the change that drops this column only after confirming that both `cubby`
and `cubby-background` serve the tag search release and that its `--after-deploy`
step finished, since that step is the last to repair tags. Nothing in the
pipeline checks this: a deploy superseded by a newer push can apply its migrations and
then skip its Workers, and a Worker from an earlier release fails to save or
search once the column is gone.

## Snapshot investigation

For Neon snapshot read-back through MCP, pass `finalize: false` explicitly to
`restore_snapshot`, omit `target_branch_id`, and use a separate endpoint on the
returned branch. `finalize: true` can replace the source branch's production
endpoint and default designation even when the restore creates a new branch; it
changes production routing. Before querying, verify both
branch IDs and endpoint assignments: the production hostname and default branch
must still point to the original production branch. Retain any unexpected branch
writes for reconciliation before removing an investigation branch.

## Baseline consolidation

Neon is the only persistent application database; dev and CI databases are
synthetic and disposable. Fresh databases apply
`20261216172925_0000_baseline/migration.sql`, including derived DDL, optional
Neon diagnostics and fresh-install system records. `db:check` compares
the resulting catalog with `schema.ts` plus desired-state derived DDL.

Compression is a database setting. Neon already uses LZ4. Verify
`SHOW default_toast_compression` when provisioning a replacement database.
Local and CI clusters use the PostgreSQL default, pglz.

`baseline.json` pins the baseline SQL hash and the count and SHA-256 fingerprint
of the complete retired ledger. The fingerprint hashes the ordered
`created_at:hash\n` rows (decimal timestamps, original SQL SHA-256 hashes). On
encountering that exact ledger, the runner transactionally replaces only
`drizzle.__drizzle_migrations` rows with the baseline record, then applies any
post-baseline migrations. It never executes baseline SQL on that database,
changes application data or resets the database. Partial, edited, extra or
unknown histories fail closed. An interrupted transaction retains the old
ledger; rerunning after adoption follows the ordinary named-history path. The
baseline hash is immutable after adoption.

A new consolidation needs explicit authorization. Before merging it, serialize
with production deployment and verify that Neon has applied the complete retired
journal. Clear any `PRODUCTION_MIGRATION_THROUGH` boundary first; retired tags
are rejected. Compare the fresh baseline catalog before any follow-on migrations
with production and record the retired ledger fingerprint read-only. After
deployment, compare the full journal with production using
`db:check --against-production`. No reset or manual deletion of production
bookkeeping is part of this procedure. If Neon is behind, apply its missing
original migrations from the preceding revision before deploying the consolidation.

### Drizzle v1 history

Each migration lives in `<UTC timestamp>_<name>/migration.sql`, whose bytes are
immutable once merged. The format-9 snapshot graph starts at
`20261216172925_0000_baseline/snapshot.json`. Keep every later
snapshot because v1 reconstructs state from the complete graph.

The runner validates applied SQL hashes before Drizzle adds `name` and
`applied_at` to legacy bookkeeping; new receipts use full folder names. SQLite
stores use Drizzle's in-place ledger upgrade under their initialization
transaction. `db:check` checks the snapshot graph against the generated model
and compares fresh replay with a model-built catalog. Run `drizzle-kit check` for
branch conflicts. Never run `generate --fix-conflicts` against history a durable
database has applied: that repair may delete migrations and demand a reset.

### Declared views during a table reshape

A view follows its source table's OID when `ALTER TABLE ... SET SCHEMA archive`
moves it. Creating a replacement public table does not rebind that view. Any
reshape of a declared view's source must recreate the view against the new
public table in the same migration. Regenerate it from
`renderDeclaredDerivedViews` and verify its values before retiring the old
source. `db:check`, including `--against-production`, rejects public views and
materialized views with catalog dependencies on `archive`.
