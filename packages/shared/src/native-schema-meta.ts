import { z } from "zod";

/**
 * Declarative native Swift codegen metadata attached directly to Zod schemas.
 * Stored in a dedicated Zod registry (never `z.globalRegistry`) so MCP and AI
 * `z.toJSONSchema` outputs remain completely unaffected.
 */
export interface NativeSchemaMeta {
  /** Override the emitted Swift type for this schema (e.g. `"CubbyAPISupport.PlainDate"`). */
  readonly swiftType?: string;
  /** Emit this schema as a standalone root in the native contract even when no typed operation reaches it. */
  readonly nativeRecord?: true;
  /** Keep this declaration as a distinct nominal Swift type instead of deduplicating into a typealias. */
  readonly swiftNominal?: true;
  /** Keep this schema `Codable` + `Hashable` in Swift (e.g. persisted in a local outbox, checkpoint, or encoded to JSON). */
  readonly nativeCodable?: true;
  /** Emit a memberwise `public init(...)` on this output struct in Swift (only when hand-written production Swift constructs it directly). */
  readonly nativeConstructible?: true;
}

export const nativeSchemaRegistry = z.registry<NativeSchemaMeta>();

/** Attach native Swift codegen metadata to a Zod schema without polluting `z.globalRegistry`. */
export function withNativeMeta<T extends z.core.$ZodType>(
  schema: T,
  meta: NativeSchemaMeta,
): T {
  nativeSchemaRegistry.add(schema, {
    ...nativeSchemaRegistry.get(schema),
    ...meta,
  });
  return schema;
}
