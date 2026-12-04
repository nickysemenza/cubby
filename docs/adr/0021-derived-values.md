# ADR 0021: Derived values

Status: Execution engine superseded by [ADR 0025](0025-radical-simplification-of-background-work.md).
Accepted October 25, 2026.

## Decision

Declare each derived computation once and publish rebuildable results
separately from saved member intent. The shared field envelope carries the
current assignment, the effective result with its provenance, and work status.
See [field resolution](../entities.md#field-resolution-and-overrides) and
[stored results](../entities.md#stored-results).

The full text is in git history.
