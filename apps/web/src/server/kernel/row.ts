/**
 * One row of a declared table by column property name. The kernel handles
 * rows of every declared table; each table's own select model is the contract.
 */
export type ColumnValues = Record<string, unknown>;
