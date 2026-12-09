import type { ActorContext } from "@cubby/schemas/context";
import type { RunId } from "@cubby/schemas/identifiers";

import type { Database } from "~/server/db/database";

export type FieldAnswerEffectCursor = {
  field: string;
  recordId: string;
};

export type SettleFieldAnswerEffectsResult = {
  settled: number;
  cursor: FieldAnswerEffectCursor | null;
  more: boolean;
};

/**
 * Field fill jobs now execute asynchronously via `BACKGROUND_QUEUE` outside
 * Run-scoped `Ask`/`AskScope` tables (ADR 0036).
 */
export async function settleFieldAnswerEffects(
  _db: Database,
  _runId: RunId,
  _actor: ActorContext,
  _options: {
    cursor?: FieldAnswerEffectCursor | null;
    limit?: number;
  } = {},
): Promise<SettleFieldAnswerEffectsResult> {
  return { settled: 0, cursor: null, more: false };
}
