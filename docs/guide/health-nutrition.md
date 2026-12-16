# Health and nutrition

## Connect and recover

Open Nutrition diary in the iPhone Library, then Health. Check the signed-in member and the phone before selecting types. The phone requests read access only. Explain household visibility before connecting. Each member connects separately. When connecting an app for health or fitness, each member can allow it to read their own archive and coaching data. In Settings → Connected apps, select Health for that app to change access. Writing nutrition history requires a separate choice there. Never include health values, exports or access credentials in tickets or diagnostics.

The phone sends recent samples first and drains older pages per type. A checkpoint advances after acknowledgement. The server checks the member, install and consent generation on uploads. Replaying the same sample is safe. An explicit deletion removes the value and leaves a tombstone against stale uploads. Large series use ordered parts in private database tables. Keep the app available during the first backfill. Large histories can take many foreground sessions.

Inspect type freshness and gaps in Health. Unlock the phone and foreground Cubby after a locked-store deferral. A long import starts while Cubby is open and continues in the background while the iPhone charges. On battery it stops when Cubby leaves the screen. iOS can end it early, and a locked phone can block Health reads. The import then resumes when Cubby opens. Review Health permissions on the phone if a type unexpectedly stays empty. Empty results cannot establish that permission was denied or a value was deleted. Snapshot types can lack deletion events. Medications and clinical records are not imported. A disconnected phone stops syncing and retains history. Use erase only for an explicit member request.

## Diary and check-in

Meals use the household time zone. A plan affects projected intake until mealtime, then counts as assumed eaten. Correct an entry with the logged, planned or skipped action. Review uncertain days before a decision. Mark a fast explicitly. Missing intake stays unknown.

A day can count as estimated when every eaten food has a supported calorie value and some brands use a proxy. Open the contributors to see the sources. A missing calorie value or a range without a supported mean still prevents that day from informing expenditure.

For a mixed meal, use `nutrition.log_meal` with one retry key for the whole event. Retry the identical request with that key if the response is lost. Choose the exact cook for leftovers, even when several cooks share a recipe. Use `nutrition_read.intake_range` to find entries and follow its cursor with the same filters. The cursor fixes the time used to resolve planned meals. Concurrent edits can still change what later pages contain.

Review a catalog link or duplicate with `nutrition_read.preview_entry_change`. Check amounts, nutrients that become unknown and the change to each person's day. Supply a verified conversion when the catalog cannot interpret a serving. Apply only the reviewed selection using `nutrition.apply_entry_change` and its fingerprint. If the review expires, preview again. Linked entries follow subsequent catalog changes. The original serving, grams, nutrients and source remain evidence and never count as a second serving.

Trend uses scale readings with source priority and closed days of intake. Wearable calorie estimates are excluded. Energy balance uses an approximate conversion between weight change and energy, so transient water changes, sparse data and incomplete logging limit precision. Check the explanation and hold reason. Each member controls their program and can accept, edit or skip. Recalculation preserves accepted targets.

## Rehearse history separately

Use synthetic data in development. For an authorized later transfer, keep the source export private. Map the member, source identifier, stable record keys, dates and units. Preview a bounded batch with coaching.upsertHistoryBatch and dryRun. Compare the receipt with the source before applying. Retry an identical request with its original batch key. Use a new key for a correction. Read back with coaching.readHistory and compare daily totals, trend and expenditure in Trend. Keep benchmarks separate from inputs. Check overlap days and avoid adding nutrition mirrors to diary intake. Each member chooses when to switch after reviewing the comparison. Archive backfill can continue.

## Release and rollback

Apply additive migrations before serving new operations. Verify the distribution profile includes HealthKit, background delivery and health records. Test a synthetic empty day, an elapsed plan, a skipped portion, a repeated batch, a deleted weigh-in and an unauthorized client. Verify the deployed release and the signed build separately. If syncing misbehaves, disconnect the affected phone and preserve the archive for recovery. Roll back the application code while retaining the additive tables and columns. A rollback cannot restore erased values or retract data already disclosed to a client.
