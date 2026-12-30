import { auditProvenance as kernelAuditProvenance } from "./field-provenance";
import { z } from "zod";
import { valueListFilterFields } from "./filter-sentinel-fields";
import { dateTime } from "./codec";
import { auditChannelSchema, writeSourceSchema } from "./context";
import { entitySchema } from "./entity";
import { eventSource } from "./event-source";
import { type ShortcodeEntity } from "./entity-manifest";
import { auditableEntities } from "./generated/entity-roster.gen";
import {
  anyShortcodeSchema,
  deviceShortcode,
  runShortcode,
  nonEmptyTuple,
} from "./identifiers";
import { imageUrlSummary } from "./image-summary";
import { oneOrMany } from "./pagination";
import { ORDER_SCOPES } from "./values/filter";

/**
 * Audit log subjects come from the entity manifest, plus evidence-only and
 * retry receipts on their original records.
 *
 * `image` is not auditable in its own right, but it is the audit subject of
 * its `ImageSighting` children (which are not entities): a sighting event is
 * recorded on the parent Image as `changes.sightings[<sighting id>]`.
 */
export const paidRetryAuditSubjects = ["email", "imageJob", "run"] as const;
export const auditChangeSubjects = [...auditableEntities, "image"] as const;
const auditSubjectEntities = [
  ...auditChangeSubjects,
  ...paidRetryAuditSubjects,
] as const;
export const auditEntitySchema = entitySchema.extract(auditSubjectEntities);
export type AuditEntityKind = z.infer<typeof auditEntitySchema>;

const auditableEntityIdSchema = anyShortcodeSchema(
  nonEmptyTuple<ShortcodeEntity>(auditSubjectEntities),
);

/** One field's `from`/`to` as stored in `AuditLog.changes`. */
export type AuditFieldChange = { from: unknown; to: unknown };

/**
 * `AuditLog.changes` as stored: a flat field diff, or — on the Image an
 * `ImageSighting` belongs to — the sighting's own diff nested by sighting id
 * (an empty object for a create). The read path flattens the nested shape
 * into `sightings.<field>` entries, so consumers only ever see field diffs.
 */
export type AuditStoredChanges =
  | Record<string, AuditFieldChange>
  | { sightings: Record<string, Record<string, AuditFieldChange>> };

export const auditLogActionSchema = z.enum(["create", "update", "delete"]);

const isoTimestampOrDate = z.union([
  z.iso.date(),
  z.iso.datetime({ offset: true }),
]);
const auditTimestampBound = z
  .string()
  .refine(
    (value) => isoTimestampOrDate.safeParse(value).success,
    "Expected an ISO calendar day or timestamp with an offset",
  );

export const auditLogListInput = z.object({
  entityKind: auditEntitySchema.optional(),
  /** Any of these entity kinds, e.g. one wayfinding domain's, less any in
   * entityKindsExclude; ANDs with entityKind. */
  ...valueListFilterFields(
    "entityKinds",
    z.array(auditEntitySchema).min(1).max(64).optional(),
  ),
  entityId: auditableEntityIdSchema.optional(),
  channel: oneOrMany(auditChannelSchema).optional(),
  writeSource: oneOrMany(writeSourceSchema).optional(),
  action: oneOrMany(auditLogActionSchema).optional(),
  /** An OAuth client id (not a Cubby entity), e.g. the one Claude registered. */
  oauthClient: z.string().min(1).optional(),
  deviceId: deviceShortcode.optional(),
  /** Everything one Run wrote, e.g. an import or an agent session. */
  runId: runShortcode.optional(),
  /** Omitted is `everyone`. Records that belong to no member always show. */
  orders: z.enum(ORDER_SCOPES).optional(),
  // Date bounds stay ISO strings over the wire. `cursor` below is opaque.
  createdAtFrom: auditTimestampBound
    .optional()
    .describe("Inclusive lower bound on createdAt, as an ISO date string"),
  createdAtTo: auditTimestampBound
    .optional()
    .describe("Inclusive upper bound on createdAt, as an ISO date string"),
  limit: z.number().int().min(1).max(500).default(50),
  cursor: z
    .string()
    .optional()
    .describe(
      "Opaque nextCursor from the previous page; pass unchanged, not a UUID or timestamp",
    ),
});

/**
 * A `changes.from`/`changes.to` value, narrowed from `z.unknown()`.
 *
 * `AuditLog.changes` is jsonb populated by `computeChanges` diffing raw DB
 * columns (`repo/audit-log.ts`) — so by the time a value round-trips through
 * Postgres it is plain JSON: string/number/boolean/null, a jsonb object
 * (e.g. a recipe's `totals`), or an array (e.g. an unordered id-set diff).
 * `z.unknown()` made this boundary unintrospectable, which is exactly why a
 * raw uuid FK value (`vendorId`, `purchaseId`, ...) could reach an MCP payload
 * unnoticed — see `getAuditLog`'s shortcode remap, the fix this schema backs.
 * `from`/`to` are optional because `JSON.stringify` drops an `undefined`
 * property entirely on write, so a genuinely-undefined side of a diff comes
 * back as a missing key, not a present `null`.
 */
export type AuditJsonValue =
  | string
  | number
  | boolean
  | null
  | AuditJsonValue[]
  | { [key: string]: AuditJsonValue };

const auditJsonValueSchema: z.ZodType<AuditJsonValue> = z.lazy(() =>
  z.union([
    z.string(),
    z.number(),
    z.boolean(),
    z.null(),
    z.array(auditJsonValueSchema),
    z.record(z.string(), auditJsonValueSchema),
  ]),
);

export const auditLogChangeSchema = z.object({
  from: auditJsonValueSchema.optional(),
  to: auditJsonValueSchema.optional(),
});

const auditLogUserOut = z
  .object({
    id: z.string(),
    name: z.string().nullable(),
    email: z.string(),
    image: z.string().nullable(),
  })
  .nullable()
  .meta({ id: "AuditLogUserOut" });

const auditLogEntryOut = z
  .object({
    entryKey: z.string(),
    provenance: kernelAuditProvenance.nullable().optional(),
    entityKind: auditEntitySchema,
    entityId: auditableEntityIdSchema.nullable(),
    /**
     * The survivor's code when the audited entity was later merged away. The
     * entry keeps the identity that received the event (`entityId`); this is
     * a read-time projection (ADR 0006).
     */
    canonicalEntityId: auditableEntityIdSchema.nullable(),
    /**
     * The subject's human display name, resolved at read time (never stored on
     * the row, which only ever held ids). Null when the entity has no name-shaped
     * column at all — an inventory entry is identified by its product and
     * location, a purchase by its vendor and date — or when the referenced row is
     * gone. Distinct from `user.name`, which names the actor, not the subject.
     */
    entityName: z.string().nullable(),
    displayImage: imageUrlSummary.nullable(),
    action: auditLogActionSchema,
    changes: z.record(z.string(), auditLogChangeSchema).nullable(),
    /**
     * Display identity for each relationship shortcode named in `changes`,
     * keyed by that shortcode and resolved at read time like `entityName`.
     * A code whose row is gone has no entry.
     */
    references: z.record(
      z.string(),
      z.object({
        name: z.string().nullable(),
        displayImage: imageUrlSummary.nullable(),
      }),
    ),
    userId: z.string(),
    channel: auditChannelSchema,
    writeSource: writeSourceSchema.nullable().optional(),
    /** What made the change, worded for display from the fields around it. */
    source: eventSource,
    /** The MCP OAuth client; its name is resolved at read time. */
    oauthClient: z
      .object({ id: z.string(), name: z.string().nullable() })
      .nullable(),
    /** The app name the client reported: a label, never proof of identity. */
    clientName: z.string().nullable().optional(),
    device: z
      .object({ id: deviceShortcode, name: z.string().nullable() })
      .nullable(),
    runId: runShortcode.nullable(),
    createdAt: dateTime,
    user: auditLogUserOut,
  })
  .meta({ id: "AuditLogEntryOut" });

export const auditLogListOut = z.object({
  entries: z.array(auditLogEntryOut),
  nextCursor: z.string().optional(),
});
export type AuditLogListOut = z.infer<typeof auditLogListOut>;
