import {
  ledgerPartyShortcode,
  runEntityId,
  runShortcode,
  userId,
} from "@cubby/schemas/identifiers";
import { sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vite-plus/test";

import { photoRunImageOrder as reexportedOrder } from "~/domains/photo-import/server/repo/photo-import";
import type { DrizzleTransaction } from "~/server/db";
import { databaseForTransaction } from "~/server/db/helpers/core";
import { AppError } from "~/server/errors/app-error";

import {
  photoDescriptionReadySql,
  photoRunImageOrder,
  type PhotoRunRow,
} from "./photo-run-lookup";
import { readPhotoRunProgress } from "./photo-run-progress";
import { loadPhotoRun, PhotoRunNotFoundError } from "./run-state";

const dialect = new PgDialect();

function makeRunRow(overrides: Partial<PhotoRunRow> = {}): PhotoRunRow {
  return {
    id: runEntityId.parse("00000000-0000-4000-8000-000000000101"),
    shortcode: runShortcode.parse("RUN-4K7M"),
    purpose: "photo_inventory",
    status: "running",
    notes: "Shelf photos",
    updatedAt: new Date("2026-06-01T12:00:00.000Z"),
    deletedAt: null,
    ledgerPartyShortcode: ledgerPartyShortcode.parse("LPY-4K7M"),
    input: null,
    actorUserId: userId.parse("user-1"),
    dispatchEventId: null,
    dispatchError: null,
    liveProgress: null,
    retiredAt: null,
    ...overrides,
  };
}

/**
 * Minimal query stub returning queued result sets for sequential `.select()`
 * chains (run lookup, then optional image/proposal reads).
 */
function makeStubDb(results: readonly (readonly unknown[])[]) {
  let index = 0;
  const makeChain = () => {
    const rows = results[index] ?? [];
    index += 1;
    const promise = Promise.resolve(rows);
    const chain = Object.assign(promise, {
      from: () => chain,
      leftJoin: () => chain,
      innerJoin: () => chain,
      where: () => chain,
      orderBy: () => chain,
      limit: () => chain,
    });
    return chain;
  };
  const client = {
    select: () => makeChain(),
  };
  // SAFETY: tests exercise only `getDb(db).select(...)` chains in the loaders.
  return databaseForTransaction(client as unknown as DrizzleTransaction);
}

async function catchAppError(fn: () => Promise<unknown>): Promise<AppError> {
  try {
    await fn();
  } catch (error) {
    if (error instanceof AppError) return error;
    throw new Error(`Expected AppError, got ${String(error)}`, {
      cause: error,
    });
  }
  throw new Error("Expected AppError, but promise resolved");
}

describe("shared photo run lookup and readiness", () => {
  const code = runShortcode.parse("RUN-4K7M");

  it("shares one image ordering and compiles the description-readiness predicate", () => {
    expect(reexportedOrder).toBe(photoRunImageOrder);

    const compiled = dialect.sqlToQuery(
      photoDescriptionReadySql(sql`source."id"`, sql`source."sha256"`),
    );
    expect(compiled.sql).toContain('FROM "ImageProcessingJob" job');
    expect(compiled.sql).toContain('job."sourceContentHash" = source."sha256"');
    expect(compiled.sql).toContain('job."supersededAt" IS NULL');
  });

  it("preserves exact unknown-run error kinds across progress, write, context, and proposals", async () => {
    const empty = () => makeStubDb([[]]);

    await expect(readPhotoRunProgress(empty(), code)).rejects.toThrow(
      PhotoRunNotFoundError,
    );
    await expect(loadPhotoRun(empty(), code)).rejects.toThrow(
      PhotoRunNotFoundError,
    );

    for (const action of ["run_context", "proposals"] as const) {
      const caught = await catchAppError(() =>
        loadPhotoRun(empty(), code, action),
      );
      expect(caught.reason).toBe("RUN_NOT_FOUND");
      expect(caught.message).toContain(code);
    }
  });

  it("rejects deleted runs on context/proposals while preserving progress and write-side lookup", async () => {
    const deletedRow = makeRunRow({
      deletedAt: new Date("2026-06-02T00:00:00.000Z"),
    });

    for (const action of ["run_context", "proposals"] as const) {
      const caught = await catchAppError(() =>
        loadPhotoRun(makeStubDb([[deletedRow]]), code, action),
      );
      expect(caught.reason).toBe("RUN_NOT_FOUND");
    }

    const writeLoaded = await loadPhotoRun(makeStubDb([[deletedRow]]), code);
    expect(writeLoaded.shortcode).toBe(code);
    expect(writeLoaded.deletedAt).toEqual(deletedRow.deletedAt);

    // Progress reads the Run, then selects images and proposals (both empty here).
    // Note: loadRunImageRows builds a subquery with an extra `.select()` before its main query.
    const progress = await readPhotoRunProgress(
      makeStubDb([[deletedRow], [], [], []]),
      code,
    );
    expect(progress.run.shortcode).toBe(code);
    expect(progress.lifecycle.phase).toBe("completed");
  });

  it("rejects wrong-purpose runs before parsing photo input with boundary-specific errors", async () => {
    // SAFETY: simulates a non-photo Run's stored JSON input to verify purpose/capability
    // checks run before `storedPhotoRunInput.parse`.
    const nonPhotoInput = {
      repairTarget: "PUR-4K7M",
    } as unknown as PhotoRunRow["input"];
    const repairRow = makeRunRow({
      purpose: "purchase_repair",
      input: nonPhotoInput,
    });
    const mailRow = makeRunRow({
      purpose: "mail_import",
      input: nonPhotoInput,
    });

    // Progress and write-side lookup enforce photo_commit capability.
    await expect(
      readPhotoRunProgress(makeStubDb([[repairRow]]), code),
    ).rejects.toThrow("forbids photo_commit");
    await expect(loadPhotoRun(makeStubDb([[repairRow]]), code)).rejects.toThrow(
      "forbids photo_commit",
    );
    await expect(
      readPhotoRunProgress(makeStubDb([[mailRow]]), code),
    ).rejects.toThrow("forbids photo_commit");

    // Read actions return RUN_CONTROL_UNSUPPORTED with purpose-specific guidance.
    for (const action of ["run_context", "proposals"] as const) {
      const repairErr = await catchAppError(() =>
        loadPhotoRun(makeStubDb([[repairRow]]), code, action),
      );
      expect(repairErr.reason).toBe("RUN_CONTROL_UNSUPPORTED");
      expect(repairErr.message).toContain(`run_read.${action}`);
      expect(repairErr.message).toContain("run_read.repair_context");

      const mailErr = await catchAppError(() =>
        loadPhotoRun(makeStubDb([[mailRow]]), code, action),
      );
      expect(mailErr.reason).toBe("RUN_CONTROL_UNSUPPORTED");
      expect(mailErr.message).not.toContain("run_read.repair_context");
    }
  });

  it("loads valid photo_inventory runs consistently across all entry points", async () => {
    const validRow = makeRunRow({
      input: {
        kind: "photo_inventory",
        processor: "cubby",
        batches: [
          {
            clientBatchId: "00000000-0000-4000-8000-000000000201",
            imageCount: 2,
            positionOffset: 0,
            state: "sealed",
          },
        ],
      },
    });

    const writeRun = await loadPhotoRun(makeStubDb([[validRow]]), code);
    const contextRun = await loadPhotoRun(
      makeStubDb([[validRow]]),
      code,
      "run_context",
    );
    const proposalsRun = await loadPhotoRun(
      makeStubDb([[validRow]]),
      code,
      "proposals",
    );
    const progress = await readPhotoRunProgress(
      makeStubDb([[validRow], [], [], []]),
      code,
    );

    expect(contextRun).toEqual(writeRun);
    expect(proposalsRun).toEqual(writeRun);
    expect(progress.run).toEqual(writeRun);
    expect(progress.run.ledgerPartyId).toBe(
      ledgerPartyShortcode.parse("LPY-4K7M"),
    );
    expect(progress.run.input?.processor).toBe("cubby");
  });
});
