# Health archive storage

Status: Implemented.

## Problem

`HealthSample` stores one row per HealthKit sample, and every row repeats text that barely varies. The member id and the type name are in the row and in both indexes. The source name is in the row. `detail` repeats the app, device and OS description, plus statistics that copy `value`.

Storing each distinct `detail` once does not work, because the per-sample statistics make most of them unique. The block has to be split.

## Decision

Keep one Postgres row per sample. Move repeated text into two small tables.

| Table           | Holds                                                                                                                                         | Key                         |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------- |
| `HealthStream`  | member, type                                                                                                                                  | `id`; unique (member, type) |
| `HealthOrigin`  | stream, source, unit, and the `sourceRevision`, `device`, `sampleType`, `aggregationStyle` and `preferredUnit` fields that the sample carried | `id`; unique (stream, hash) |
| `HealthReading` | `uuid`, `start`, `end`, `value`, `streamId`, `originId`, `parts`, `flags`, `label`, `extra`                                                   | (`streamId`, `uuid`)        |

`HealthReading` has one more index, (`streamId`, `start`), for charts, browsing and coverage dates. The current time index also carries `uuid`. Leaving it out saves about 50 bytes a row, and Postgres can sort the few rows that share a start time.

`HealthReadingPart` holds details too large for one row, keyed by stream, `uuid` and index. `HealthCoverage` keeps its shape.

`originId` has no foreign key. With one, an erase would scan every reading for each origin it deletes.

### What `flags` and `extra` hold

`flags` records which fields were left out because the columns already say the same thing: `count` of 1, `cumulativeSum` equal to `value`, and `discreteStatistics` whose four values all equal `value` and whose interval equals the sample's.

Every split is rebuilt and compared with the original text before it is stored. If one byte differs, the `detail` is kept whole and a flag says so. Everything the columns do not already say stays in `extra`: metadata, series, beats, external ids and any field this plan does not name. The code is in `apps/web/src/domains/health/server/repo/detail-codec.ts`.

### Behaviour that stays the same

- The upload contract, so the installed iPhone build keeps working.
- A deletion leaves a row with only its key, and that row rejects later uploads of the same sample.
- Snapshot types still replace values under a stable key. The comparison uses the origin, flags and `extra` in place of `detail`.
- Uploads already hold one advisory lock per member and type. Origins belong to a stream, so two uploads never create origins for the same stream at once and need no extra lock.
- Erase deletes the member's readings, origins and streams.
- Charts group by source and unit, never by origin id. One source has many origins as its versions change.

## Alternatives

| Option                         | Why not                                                                                                                                                                                               |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Compressed chunks in Postgres  | Smaller again, but deletions arrive as a UUID with no date, so each needs a lookup table. Every chart, page and correction has to unpack a chunk.                                                     |
| Compressed chunks in R2        | Adds publishing, cleanup and erase across two stores. The existing media bucket is public, so it would need a private one.                                                                            |
| One SQLite Durable Object each | It fits the 10 GB limit and stores rows more compactly. But consent, erase and coaching all use Health rows inside Postgres transactions, and ADR 0025 and ADR 0034 keep household facts in Postgres. |
| Leave it                       | Works today. Each new member adds a full-size history, and copies and restores of the database grow with it.                                                                                          |

Reconsider a Durable Object if Health traffic alone starts to keep Neon awake.

## Retention

Keep every authorized type. After the change, storage cost is not a reason to drop any of them. A member who wants less can deselect types, which also shortens the first import.

## Rollout

One PR replaces the tables. The phone still holds every original, so history is imported again instead of converted.

1. The migration creates the new tables, drops `HealthSample` and `HealthSamplePart`, clears coverage and ends the current phone connection. Connected-app permissions stay.
2. Reconnect Health on the phone. A new connection starts with empty checkpoints, so the full history uploads into the new tables.
3. Check coverage, sample details, charts and storage size.

Charts, browsing and weigh-ins are incomplete until the import finishes. Undoing the change means another import.
