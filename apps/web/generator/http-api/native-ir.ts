import type { z } from "zod";

export type NativeJsonSchema = z.core.JSONSchema.JSONSchema;

export interface NativeCatalogEntry {
  id: string;
  kind: "query" | "mutation";
  input: "none" | "null" | "body";
}

export interface NativeOperation extends NativeCatalogEntry {
  body?: string;
  output: string;
  method?: string;
  doc?: string;
}

export interface NativeWorkflowCommand {
  id: string;
  label: string;
  confirmation: string | null;
  booleanInputs: readonly string[];
  runIdsPath: string | null;
  navigateRunPath: string | null;
  success: string | null;
  changed: readonly string[];
  resultFields: readonly { readonly label: string; readonly path: string }[];
}

/** Shared schema for native operations and the Swift emitter. */
export interface NativeContract {
  /** Every HTTP query/mutation id/kind/input-shape (for `operation-catalog.json`). */
  catalog?: readonly NativeCatalogEntry[];
  /** Native-declared typed operations only (emitted on `CubbyClient` + models). */
  operations: readonly NativeOperation[];
  /** JSON Schema components reachable from `operations` + `records`. */
  models: Readonly<Record<string, NativeJsonSchema>>;
  /** Standalone record schema references (`output/...`) kept as model roots. */
  records: readonly string[];
  /** Declared user workflow commands (for `WorkflowCommands.swift`), sorted by `id`. */
  commands?: readonly NativeWorkflowCommand[];
}
