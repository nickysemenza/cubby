# Production Durable Object SQL

Use the operator CLI to investigate application SQLite state in one deployed
Cubby Durable Object. The CLI uses the operator's Cloudflare credentials and a
service binding to the production Worker. All eight SQLite-backed classes are
available. Instances that use only KV or WebSocket state can have an empty
application schema. Use normal Cubby tools for household entities in Postgres.

Use an active Wrangler login or set `CLOUDFLARE_API_TOKEN`. The credentials
need access to list Durable Objects and start a remote binding session in the
Cubby account. The deployed Cubby Worker must export `DurableObjectSql`.

## Inspect an object

1. List instances in the relevant binding. Resolve the exact instance before
   sending SQL. Cloudflare's inventory is a point-in-time view and can include
   instances with no stored data.
2. Inspect the application schema. Opening an instance runs its usual startup
   code, which can apply pending schema migrations or re-arm an alarm.
3. Query one object with bound parameters. Select the columns needed to answer
   the question and use a predicate that limits the scan. Check the reported
   rows read. When a read is truncated, the count reflects the work up to the
   point where the cursor stopped. The output cap does not limit scan cost.

```sh
pnpm --silent do-sql list --binding AI_RESPONSE_CACHE
pnpm --silent do-sql schema --binding AI_RESPONSE_CACHE --id "$OBJECT_ID"
pnpm --silent do-sql query --binding AI_RESPONSE_CACHE --id "$OBJECT_ID" \
  --sql 'SELECT lease_expires_at FROM responses WHERE key = ?' \
  --params '["synthetic-cache-key"]'
```

Set `OBJECT_ID` to the exact ID from the listing. Pass parameters in placeholder
order as a JSON array of strings, finite numbers, or `null`. Query results
contain a `columns` array and positional `rows`. Check `truncated` before
drawing conclusions from the returned rows. Use `--silent` to suppress pnpm's
command echo, which can include query text and parameters.

Treat SQL results as private household evidence. Use synthetic examples in
issues, PRs, tests, and shared diagnostics. The query entrypoint reports
operation metadata. Sampled Cloudflare and Sentry SQLite spans can include
statement text. Bind private values as parameters and keep them out of SQL
literals.

## Apply an authorized repair

Follow the [maintenance exception](../agents/domain-rules.md#production-changes)
for a member-authorized data-only repair. Select the target rows first. Retain
the relevant prior values privately and constrain the write to those rows and
expected values. Execute one `INSERT`, `UPDATE`, or `DELETE` with `--write`.
Check the reported rows written and query the rows again to verify the result
and preservation. Cloudflare counts index updates in `rowsWritten`. If the
write outcome is uncertain, read back before retrying.
Use the [Durable Object schema migration workflow](../development.md#durable-object-sqlite-schemas)
for schema changes.
