import { createHash } from "node:crypto";
import { drizzle } from "drizzle-orm/node-postgres";
import { expect, it } from "vitest";

import { createDatabase } from "~/server/db/database-runtime";
import { relationalSchema } from "~/server/db/schema";
import { settleAskOutcome } from "~/server/kernel/ask";
import { productionKernel } from "~/server/kernel/kernel";

import { migrateDatabase } from "./db-migrate";
import { withMigrationDatabase } from "./test-database-lease";

it("supersedes a paid-uncertain image request while retaining its diagnostics and usage", async () => {
  await withMigrationDatabase(async (client) => {
    const migrate = (through?: string) =>
      migrateDatabase(drizzle({ client, paramsInErrors: true }), { through });
    await migrate("20261201202658_ask_send_route");
    const imageId = crypto.randomUUID();
    const jobId = crypto.randomUUID();
    const oldAskId = crypto.randomUUID();
    const attemptId = crypto.randomUUID();
    const hash = "a".repeat(64);
    await client.query(
      `
      INSERT INTO "Entity" (id, kind, shortcode) VALUES
        ($1, 'image', 'IMG-SYNTH'), ($2, 'imageJob', 'IPR-SYNTH')`,
      [imageId, jobId],
    );
    await client.query(
      `
      INSERT INTO "Image" (id, shortcode, key, filename, "contentType", size, status, sha256)
      VALUES ($1, 'IMG-SYNTH', 'tests/synthetic.jpg', 'synthetic.jpg', 'image/jpeg', 100, 'UPLOADED', $2)`,
      [imageId, hash],
    );
    await client.query(
      `
      INSERT INTO "Ask" (id, "inputHash", feature, producer, "promptVersion", input, state, "sentAt", "lastError")
      VALUES ($1, 'synthetic-legacy-hash', 'image.cloud', 'image', '1', '{}', 'unknown', '2026-01-01', 'Synthetic uncertainty')`,
      [oldAskId],
    );
    await client.query(
      `
      INSERT INTO "ImageProcessingJob" (id, shortcode, "imageId", kind, state, "sourceContentHash", "processorRevision", lane, "askId", "attemptId")
      VALUES ($1, 'IPR-SYNTH', $2, 'describe_image', 'pending', $3, 1659279773, 'cloud', $4, $5)`,
      [jobId, imageId, hash, oldAskId, attemptId],
    );
    await client.query(
      `
      INSERT INTO "AiUsage" (feature, provider, model, operation, "jobKind", "jobId", "durationMs", "chargedCost")
      VALUES ('image-description', 'openai', 'gpt-6-luna', 'synthetic', 'image_processing_attempt', $1, 10, 0.001)`,
      [attemptId],
    );
    await client.query(
      `INSERT INTO "Pass" (name, key) VALUES ('image.cloud', $1)`,
      [oldAskId],
    );

    await migrate();

    const {
      rows: [legacy],
    } = await client.query(
      `
      SELECT state, "cancelledAt" IS NOT NULL AS cancelled, "lastError", "sentAt"::date::text AS sent
      FROM "Ask" WHERE id = $1`,
      [oldAskId],
    );
    expect(legacy).toEqual({
      state: "unknown",
      cancelled: true,
      lastError: "Synthetic uncertainty",
      sent: "2026-01-01",
    });
    const query = drizzle({ client, relations: relationalSchema });
    const db = createDatabase(() => ({
      client: query,
      withConnection: (operation) => operation(query),
    }));
    await expect(
      settleAskOutcome(
        db,
        (await productionKernel()).registry,
        "synthetic-legacy-hash",
        "retry",
        "member",
        true,
      ),
    ).rejects.toThrow('is not in a state that "retry" applies to');
    const {
      rows: [usage],
    } = await client.query(
      `SELECT "chargedCost" FROM "AiUsage" WHERE "jobId" = $1`,
      [attemptId],
    );
    expect(usage).toEqual({ chargedCost: 0.001 });
    const {
      rows: [pass],
    } = await client.query(
      `SELECT "cancelledAt" IS NOT NULL AS cancelled FROM "Pass" WHERE key = $1`,
      [oldAskId],
    );
    expect(pass).toEqual({ cancelled: true });
    const { rows } = await client.query<{
      id: string;
      kind: string;
      askId: string;
      feature: string;
      inputHash: string;
      input: { input: { generation: number } };
    }>(
      `
      SELECT j.id, j.kind, j."askId", a.feature, a."inputHash", a.input
      FROM "ImageProcessingJob" j JOIN "Ask" a ON a.id = j."askId"
      WHERE j."imageId" = $1 AND j."supersededAt" IS NULL ORDER BY j.kind`,
      [imageId],
    );
    expect(rows.map((row) => row.kind)).toEqual([
      "describe_image",
      "identify_image",
      "subject_lift",
    ]);
    expect(rows[0]).toMatchObject({
      id: jobId,
      feature: "image.process",
      input: { input: { generation: 1 } },
    });
    expect(rows[0]?.askId).not.toBe(oldAskId);
    const envelope = `{"feature":"image.process","input":{"generation":1,"imageId":"${imageId}","kind":"describe_image","processorRevision":1659279773,"receiptId":"${jobId}","sourceContentHash":"${hash}"},"model":null,"outputRevision":"1","parameters":null,"producer":"image","promptVersion":"1","tier":null}`;
    expect(rows[0]?.inputHash).toBe(
      createHash("sha256").update(envelope).digest("hex"),
    );
    await migrate();
    const {
      rows: [count],
    } = await client.query(
      `SELECT count(*)::int AS n FROM "ImageProcessingJob" WHERE "imageId" = $1`,
      [imageId],
    );
    expect(count).toEqual({ n: 3 });
  });
});
