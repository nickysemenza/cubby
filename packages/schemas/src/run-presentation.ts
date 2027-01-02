import { z } from "zod";

import { reportBlock } from "./entity-report";
import { reportSlot } from "./entity-report-slots";

const runNoticeTone = z.enum(["destructive", "warning", "muted", "positive"]);

const runFailureNotice = z
  .object({
    title: z.string(),
    detail: z.string().nullable(),
  })
  .meta({ id: "RunFailureNotice" });
export type RunFailureNotice = z.infer<typeof runFailureNotice>;

const runWorkNotice = z
  .object({
    id: z.string(),
    tone: runNoticeTone,
    title: z.string(),
    message: z.string().nullable(),
    footnote: z.string().nullable(),
    /** IDs referencing `availableCommands` that belong inside this notice. */
    commandIds: z.array(z.string()),
    webHandoff: z
      .object({
        label: z.string(),
        section: z.string(),
      })
      .optional(),
  })
  .meta({ id: "RunWorkNotice" });
export type RunWorkNotice = z.infer<typeof runWorkNotice>;

const runWorkHandoff = z
  .object({
    id: z.string(),
    label: z.string(),
    section: z.string(),
  })
  .meta({ id: "RunWorkHandoff" });
export type RunWorkHandoff = z.infer<typeof runWorkHandoff>;

/**
 * Additive server-composed presentation for a Run's Work surface so Web and
 * native render notices, command placement, handoffs, slot order, and empty
 * outcomes without duplicating Run status/wording rules locally.
 */
export const runWorkPresentation = z
  .object({
    isEnded: z.boolean(),
    isFailedOrStopped: z.boolean(),
    isLive: z.boolean(),
    stageLabel: z.string(),
    failureNotice: runFailureNotice.nullable(),
    notices: z.array(runWorkNotice),
    handoffs: z.array(runWorkHandoff),
    orderedWorkSlots: z.array(reportSlot),
    emptyWorkOutcome: z.string().nullable(),
    emptyPhotoBatchMessage: z.string().nullable(),
    shouldShowPhotoProgress: z.boolean(),
    awaitsPhotoReview: z.boolean(),
    commandPlacement: z.object({
      barIds: z.array(z.string()),
      menuIds: z.array(z.string()),
    }),
    blocks: z.array(reportBlock),
  })
  .meta({ id: "RunWorkPresentation" });
export type RunWorkPresentation = z.infer<typeof runWorkPresentation>;
