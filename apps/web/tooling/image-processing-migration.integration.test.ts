import { createHash } from "node:crypto";
import { drizzle } from "drizzle-orm/node-postgres";
import { expect, it, vi } from "vitest";
import { syntheticImageProviders } from "~/server/domains/image-processing/repo/image-pipeline.fixtures";

import { createDatabase } from "~/server/db/database-runtime";
import { relationalSchema } from "~/server/db/schema";
import { runQueuedAsks, settleAskOutcome } from "~/server/kernel/ask";
import { stopUnregisteredWork } from "~/server/kernel/claim";
import { runOnePass } from "~/server/kernel/pass";
import { retentionPass } from "~/server/workflows/retention-pass";
import { productionKernel } from "~/server/kernel/kernel";

import { migrateDatabase } from "./db-migrate";
import { createPostgresPool } from "./postgres-pool";
import { withMigrationDatabase } from "./test-database-lease";

it("replays cutover-exhausted image work once and preserves the paid-uncertain request", async () => {
  await withMigrationDatabase(async (client, databaseUrl) => {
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

    for (const [kind, revision, cancelled] of [
      ["identify_image", 912080491, false],
      ["subject_lift", 2, true],
    ] as const) {
      const predecessor = crypto.randomUUID();
      const receipt = crypto.randomUUID();
      const code = cancelled ? "IPR-H7FT2" : "IPR-H7FT3";
      await client.query(
        `INSERT INTO "Entity" (id,kind,shortcode) VALUES ($1,'imageJob',$2)`,
        [receipt, code],
      );
      await client.query(
        `INSERT INTO "Ask" (id,"inputHash",feature,producer,"promptVersion",input,
            attempts,"maxAttempts","cancelledAt")
          VALUES ($1,$2,$3,'image','1','{}',3,3,CASE WHEN $4 THEN now() END)`,
        [
          predecessor,
          predecessor,
          cancelled ? "image.device" : "image.cloud",
          cancelled,
        ],
      );
      await client.query(
        `INSERT INTO "ImageProcessingJob" (id,shortcode,"imageId",kind,state,
            "sourceContentHash","processorRevision",lane,"askId",attempts)
          VALUES ($1,$2,$3,$4,'pending',$5,$6,$7,$8,11)`,
        [
          receipt,
          code,
          imageId,
          kind,
          hash,
          revision,
          cancelled ? "device" : "cloud",
          predecessor,
        ],
      );
    }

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
      attempts: number;
      id: string;
      kind: string;
      askId: string;
      feature: string;
      inputHash: string;
      input: { input: { generation: number } };
    }>(
      `
      SELECT j.id, j.kind, j."askId", a.feature, a."inputHash", a.input, a.attempts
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
    expect(rows.map(({ attempts }) => attempts)).toEqual([0, 0, 0]);
    const { registry, startPass } = await productionKernel();
    const repairPass = { ...retentionPass, window: undefined };
    await stopUnregisteredWork(db, {
      ...registry,
      asks: new Map(
        [...registry.asks].filter(
          ([feature]) => !feature.startsWith("image.process"),
        ),
      ),
    });
    expect(await runQueuedAsks(db, registry, 1)).toBe(0);
    const poisoned = await client.query(
      `SELECT attempts, "maxAttempts", "lastError" FROM "Ask" WHERE id = $1`,
      [rows[0]?.askId],
    );
    expect(poisoned.rows).toEqual([
      {
        attempts: 4,
        maxAttempts: 4,
        lastError: "Unregistered Ask kind: image.process",
      },
    ]);

    const pool = createPostgresPool({ connectionString: databaseUrl });
    const workerQueries = drizzle({
      client: pool,
      relations: relationalSchema,
    });
    const workerDb = createDatabase(() => ({
      client: workerQueries,
      withConnection: (operation) => operation(workerQueries),
    }));
    const ports = syntheticImageProviders(hash);
    try {
      // Promote the existing maintenance pass so this fixture has no clock dependency.
      await startPass(workerDb, repairPass);
      expect(
        await runOnePass(workerDb, {
          ...registry,
          passes: new Map([[repairPass.name, repairPass]]),
        }),
      ).toBe(true);
      const repaired = await client.query(
        `SELECT j.kind, a.attempts, a."inputHash", a."cancelledAt"
         FROM "ImageProcessingJob" j JOIN "Ask" a ON a.id=j."askId"
         WHERE j."imageId"=$1 ORDER BY j.kind`,
        [imageId],
      );
      const [description, identification, cutout] = repaired.rows;
      expect(
        [description, identification].map(({ attempts }) => attempts),
      ).toEqual([0, 0]);
      expect(description).toMatchObject({ cancelledAt: null });
      expect(identification).toMatchObject({ cancelledAt: null });
      expect(description.inputHash).not.toBe(rows[0]?.inputHash);
      expect(identification.inputHash).not.toBe(rows[1]?.inputHash);
      expect(cutout).toMatchObject({
        kind: "subject_lift",
        inputHash: rows[2]?.inputHash,
      });
      expect(cutout.cancelledAt).not.toBeNull();
      expect(await runQueuedAsks(workerDb, registry, 1)).toBe(1);
      expect(await runQueuedAsks(workerDb, registry, 1)).toBe(1);
      expect(await runQueuedAsks(workerDb, registry, 1)).toBe(0);
      expect(ports.identify).toHaveBeenCalledOnce();
      expect(ports.describeImage).toHaveBeenCalledOnce();
      const accepted = await client.query(
        `SELECT j.kind, a.state, count(b."inputHash")::int AS answers
         FROM "ImageProcessingJob" j JOIN "Ask" a ON a.id=j."askId"
         LEFT JOIN "Answer" b ON b."inputHash"=a."inputHash"
         WHERE j."imageId"=$1 AND j.state='ready' GROUP BY j.kind,a.state ORDER BY j.kind`,
        [imageId],
      );
      expect(accepted.rows).toEqual([
        { kind: "describe_image", state: "answered", answers: 1 },
        { kind: "identify_image", state: "answered", answers: 1 },
      ]);
    } finally {
      vi.restoreAllMocks();
      await pool.end();
    }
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

it("withdraws unassigned device Asks, revives cutouts, and preserves assignments", async () => {
  await withMigrationDatabase(async (client) => {
    const migrate = (through?: string) =>
      migrateDatabase(drizzle({ client, paramsInErrors: true }), { through });
    await migrate("20261203152852_email_pending_relevance_read");
    await client.query(`
      INSERT INTO "Entity" (id, kind, shortcode)
      SELECT md5(entity || n)::uuid, entity,
        CASE WHEN entity = 'image' THEN 'IMG' ELSE 'IPR' END || '-CUT' || n
      FROM generate_series(1, 3) n CROSS JOIN (VALUES ('image'), ('imageJob')) e(entity);
      INSERT INTO "Image" (id, shortcode, key, filename, "contentType", size, status, sha256)
      SELECT md5('image' || n)::uuid, 'IMG-CUT' || n, 'tests/cutout-' || n,
        'synthetic.jpg', 'image/jpeg', 100, 'UPLOADED', repeat('b', 64)
      FROM generate_series(1, 3) n;
      INSERT INTO "Ask" (id, "inputHash", feature, producer, "promptVersion", input,
        "availableAt", "claimToken", "claimDeadline", "cancelledAt")
      SELECT md5('ask' || n)::uuid, 'synthetic-device-cutout-' || n,
        'image.process.lift', 'image', '1', '{}', now() + interval '24 hours',
        CASE WHEN n = 3 THEN gen_random_uuid() END,
        CASE WHEN n = 3 THEN now() + interval '1 hour' END,
        CASE WHEN n = 2 THEN now() END
      FROM generate_series(1, 3) n;
      INSERT INTO "ImageProcessingJob" (id, shortcode, "imageId", kind, state,
        "sourceContentHash", "processorRevision", lane, "askId", "lastError", "leaseUntil")
      SELECT md5('imageJob' || n)::uuid, 'IPR-CUT' || n, md5('image' || n)::uuid,
        'subject_lift', CASE WHEN n = 2 THEN 'failed' ELSE 'pending' END,
        repeat('b', 64), 2, 'device', md5('ask' || n)::uuid,
        CASE WHEN n = 2 THEN 'device_unavailable' END,
        CASE WHEN n = 3 THEN now() + interval '1 hour' END
      FROM generate_series(1, 3) n;
    `);
    await migrate();
    const read = () =>
      client
        .query(`
      SELECT j.state, j."lastError", a."cancelledAt" IS NOT NULL AS cancelled,
        a."claimToken" IS NOT NULL AS claimed, a."availableAt" <= now() AS due
      FROM "ImageProcessingJob" j JOIN "Ask" a ON a.id = j."askId"
      WHERE j.shortcode LIKE 'IPR-CUT%' ORDER BY j.shortcode
    `)
        .then(({ rows }) => rows);
    const expected = [
      {
        state: "pending",
        lastError: null,
        cancelled: true,
        claimed: false,
        due: false,
      },
      {
        state: "pending",
        lastError: null,
        cancelled: true,
        claimed: false,
        due: false,
      },
      {
        state: "pending",
        lastError: null,
        cancelled: false,
        claimed: true,
        due: true,
      },
    ];
    expect(await read()).toEqual(expected);
    await migrate();
    expect(await read()).toEqual(expected);
  });
});
