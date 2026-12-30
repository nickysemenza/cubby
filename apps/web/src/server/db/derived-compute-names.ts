// Apart from the table schema, so search can name its pending work without it.

/** The `DerivedDirtyTarget.compute` name a pending sweep of a derived target holds. */
export const sweepMarker = (target: string) => `sweep:${target}`;

/** The `DerivedDirtyTarget.compute` name a captured input table write holds. */
export const tableDirtyCompute = (table: string) => `table:${table}`;
