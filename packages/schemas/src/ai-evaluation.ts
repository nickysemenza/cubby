import { z } from "zod";

/** Stored marker distinguishing a member stop from other retained cancellations. */
export const MEMBER_CANCELLED_AI_WORK = "Cancelled by a member";

/** Public confidence labels and eligible empty-field filling share one boundary. */
export const HIGH_CONFIDENCE_PROBABILITY = 0.85;

/** The least probability at which a best guess stands in for a value nobody
 * has set. Below it, the guess is only a prediction to review. */
export const BASELINE_GUESS_PROBABILITY = 0.1;

/** How the model answered: a confident pick, its best guess, or nothing. */
export const suggestionAnswer = z.enum(["pick", "guess", "none"]);

const aiDependencyStamp = z
  .object({
    feature: z.string().min(1),
    promptVersion: z.string().min(1),
    generation: z.number().int().nonnegative(),
    policyFingerprint: z.string(),
  })
  .meta({ id: "AiDependencyStamp" });
export const aiProvenance = z.object({
  dependencies: z.array(aiDependencyStamp),
  inputFingerprint: z.string(),
  optionFingerprint: z.string(),
  model: z.string().nullable(),
});
export type AiProvenance = z.infer<typeof aiProvenance>;

export const aiRefreshManifest = z.record(
  z.string(),
  z.object({
    promptVersion: z.string(),
    policyFingerprint: z.string(),
    generation: z.number().int().nonnegative(),
  }),
);
export type AiRefreshManifest = z.infer<typeof aiRefreshManifest>;
export const aiRefreshActivation = z.object({
  observationEpoch: z.number().int().nonnegative().default(0),
  revision: z.number().int().nonnegative().default(0),
  release: z.string(),
  manifest: aiRefreshManifest,
  activatedAt: z.iso.datetime(),
  enabled: z.boolean(),
});
export const aiRefreshRunInput = z.object({
  kind: z.literal("ai_refresh"),
  discovery: z.boolean().default(false),
  activation: aiRefreshActivation,
  emails: z
    .array(z.object({ emailId: z.uuid(), checksum: z.string().nullable() }))
    .max(200)
    .optional(),
  mailboxId: z.string().optional(),
});
export type AiRefreshRunInput = z.infer<typeof aiRefreshRunInput>;
export const aiRefreshProgress = z.object({
  attempt: z.number().int().nonnegative().default(0),
  selected: z.number().int().nonnegative().default(0),
  completed: z.number().int().nonnegative().default(0),
  blocked: z.number().int().nonnegative().default(0),
  failed: z.number().int().nonnegative().default(0),
  queued: z.number().int().nonnegative().optional(),
  resultReady: z.number().int().nonnegative().optional(),
  obsolete: z.number().int().nonnegative().optional(),
  cancelled: z.number().int().nonnegative().optional(),
  errors: z.array(z.string()).max(10).optional(),
});

/**
 * Ordered provider input evidence retained with field correction identity recipes.
 */
export const capturedFieldInput = z.object({
  feature: z.string(),
  promptVersion: z.string(),
  operation: z.string(),
  model: z.string(),
  fingerprint: z.string(),
});
