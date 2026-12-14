import { z } from "zod";
import { ledgerPartyRefOut } from "./ledger-party-fields";
import { ledgerPartyShortcode } from "./identifiers";

const type = z
  .string()
  .min(1)
  .max(160)
  .regex(/^[A-Za-z0-9_.-]+$/);
const instant = z.iso.datetime({ offset: true });
const identity = z.object({ type, uuid: z.uuid() });
const connection = z.object({ generation: z.uuid() });
const client = z.string().trim().min(1).max(256);
export const healthGrant = z.object({
  client,
  read: z.boolean(),
  history: z.boolean(),
});
export const healthConsent = z.object({
  types: z.array(type).min(1).max(512),
  shareWithHousehold: z.literal(true),
  generation: z.uuid(),
});
export const healthDisconnect = z.object({ erase: z.boolean() });
export const healthAck = z.object({ accepted: z.boolean() });
export const healthScope = z.object({
  member: ledgerPartyShortcode.optional(),
});
const healthSample = identity.omit({ type: true }).extend({
  start: instant,
  end: instant,
  source: z.string().max(512),
  unit: z.string().max(120).nullable(),
  value: z.number().nullable(),
  detail: z.string().max(128000).nullable(),
  parts: z.number().int().min(0).max(8192),
  label: z.string().max(400).nullable().optional(),
});
export const healthPart = identity.extend({
  ...connection.shape,
  index: z.number().int().min(0).max(8191),
  data: z.string().min(1).max(128000),
});
export const healthBatch = connection.extend({
  type,
  samples: z.array(healthSample).max(200),
  deleted: z.array(z.uuid()).max(500),
  complete: z.boolean(),
});
const healthCheck = z.object({
  type,
  checkedAt: instant.nullable(),
  earliestAuthorized: instant.nullable(),
  state: z.enum([
    "idle",
    "syncing",
    "upToDate",
    "possiblyStale",
    "waitingForUnlock",
    "needsAuthorization",
    "pausedForConsent",
    "unavailable",
    "failed",
  ]),
});
export const healthProgress = connection.extend({
  checks: z.array(healthCheck).max(512),
});
export type HealthProgress = z.infer<typeof healthProgress>;
export const healthStatus = z.object({
  member: ledgerPartyShortcode,
  owner: z.boolean(),
  members: z.array(ledgerPartyRefOut),
  connected: z.boolean(),
  generation: z.uuid().nullable(),
  types: z.array(type),
  grants: z.array(healthGrant),
  checks: z.array(healthCheck),
  coverage: z.array(
    z.object({
      type,
      count: z.number(),
      earliest: instant.nullable(),
      latest: instant.nullable(),
      checkedAt: instant,
      complete: z.boolean(),
    }),
  ),
});
export const healthBrowse = healthScope.extend({
  type,
  from: instant.optional(),
  before: instant.optional(),
  cursor: z
    .string()
    .max(96)
    .refine((value) => {
      const [date, id, extra] = value.split("/");
      return (
        !extra &&
        instant.safeParse(date).success &&
        z.uuid().safeParse(id).success
      );
    })
    .optional(),
  limit: z.number().int().min(1).max(200).default(50),
});
export const healthPage = z.object({
  samples: z.array(healthSample.omit({ detail: true })),
  nextCursor: z.string().nullable(),
});
export const healthDetail = healthScope.extend({
  ...identity.shape,
  index: z.number().int().min(0).max(8191),
});
export const healthDetailOut = z.object({
  data: z.string(),
  parts: z.number().int(),
});
export type HealthBatch = z.infer<typeof healthBatch>;
export type HealthPart = z.infer<typeof healthPart>;
export type HealthGrant = z.infer<typeof healthGrant>;

export const healthSeriesInput = healthScope.extend({
  type,
  days: z.number().int().min(1).max(90),
});
const healthSeriesPoint = z
  .object({ day: z.iso.date(), value: z.number() })
  .meta({ id: "HealthSeriesPoint" });
export const healthSeriesOut = z.object({
  points: z.array(healthSeriesPoint),
  unit: z.string().nullable(),
  label: z.string(),
});
