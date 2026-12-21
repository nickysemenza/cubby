import type { RunId } from "@cubby/schemas/identifiers";
import { verifyStagedImageResult } from "@cubby/schemas/purchase-agent-services";
import {
  FAST_VISION_DECISION_MODEL,
  VISION_DECISION_MODEL,
} from "@cubby/schemas/values/ai/models";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import type { z } from "zod";

import {
  insertOperation,
  readOperation,
} from "~/domains/run/server/repo/run-operation";
import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";

type Verdict = z.output<typeof verifyStagedImageResult>;

// Both callers validate the Run, reservation, grant and bytes before this point.
// This receipt answers only the visual question. It grants no attachment rights.
export async function verifyCoverOnce(
  db: Database,
  input: {
    runId: RunId;
    stagedMediaKey: string;
    digest: string;
    verifier?: string;
    contentType: string;
    expectedProduct: string;
  },
  classify: () => Promise<Verdict>,
): Promise<Verdict> {
  const kind = "browser.cover_verification";
  const fingerprint = await sha256Hex(
    JSON.stringify([
      "product-photo-v1",
      ...(input.verifier
        ? ["included", input.verifier]
        : [FAST_VISION_DECISION_MODEL, VISION_DECISION_MODEL]),
      input.digest,
      input.contentType,
      input.expectedProduct,
    ]),
  );
  const key = { runId: input.runId, operationId: kind + ":" + fingerprint };
  const client = getDb(db);
  const saved = await readOperation(client, key);
  if (
    saved?.kind === kind &&
    saved.state === "completed" &&
    saved.inputFingerprint === fingerprint
  ) {
    const result = verifyStagedImageResult.safeParse(saved.result);
    if (result.success && result.data.verdict === "product_photo")
      return { ...result.data, stagedMediaKey: input.stagedMediaKey };
  }
  const verdict = await classify();
  if (verdict.verdict === "product_photo") {
    await insertOperation(
      client,
      {
        ...key,
        kind,
        inputFingerprint: fingerprint,
        state: "completed",
        result: verdict,
      },
      { ifAbsent: true },
    );
  }
  return verdict;
}
