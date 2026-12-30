import { IMAGE_METADATA_REVISION } from "@cubby/schemas/image";
import { fromPartial } from "@total-typescript/shoehorn";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vite-plus/test";

import {
  createDatabase,
  type DatabaseClient,
} from "~/server/db/database-runtime";

import { imageOperatorReport } from "./report-image-operator";

const dialect = new PgDialect();
const fixture = {
  id: "00000000-0000-4000-8000-000000000001",
  status: "UPLOADED",
  contentType: "image/jpeg",
  storageStatus: "available",
  renderStatus: "verified",
  detectedContentType: null,
  size: null,
  width: null,
  height: null,
  verifiedAt: null,
  hasHash: false,
  hasMetadata: false,
  metadataRevision: null,
  metadataOutcome: null,
  metadataError: null,
  capturedAt: null,
  source: null,
  sourcePageUrl: null,
  photoEmbeddedAt: null,
  photoEmbedFailedAt: null,
  photoEmbedAttempts: 0,
};

async function readReport(
  input: Partial<Pick<typeof fixture, "contentType" | "status">> & {
    metadataRevision?: number | null;
    metadataOutcome?: string | null;
    pendingJob?: boolean;
    storageStatus?: string | null;
  },
) {
  const queries: string[] = [];
  const client = fromPartial<DatabaseClient>({
    async execute(query: SQL, mode?: string) {
      if (mode !== "objects") throw new Error("Expected an object-row query");
      const { sql } = dialect.sqlToQuery(query);
      queries.push(sql);
      if (sql.includes('FROM "Image" i')) return [{ ...fixture, ...input }];
      if (sql.includes('FROM "ImageProcessingJob" j'))
        return input.pendingJob
          ? [
              {
                shortcode: null,
                kind: "describe_image",
                state: "pending",
                attempts: 0,
                lastError: null,
                waitReason: null,
                lane: "cloud",
                run: null,
                durationMs: null,
                superseded: false,
                createdAt: new Date().toISOString(),
              },
            ]
          : [];
      if (sql.includes('JOIN "Entity" e'))
        return [
          {
            kind: "product",
            shortcode: "SYNTHETIC",
            role: "product.image",
            purpose: null,
          },
        ];
      return [];
    },
  });
  const db = createDatabase(() => ({
    client,
    withConnection: (run) => run(client),
  }));
  return { report: await imageOperatorReport(db, "SYNTHETIC"), queries };
}

describe("image operator integrity", () => {
  it.each([
    {
      metadataRevision: null,
      pendingJob: true,
      state: { kind: "not_reached", label: "Pending" },
      summary: "Image checks or processing pending",
    },
    {
      metadataRevision: IMAGE_METADATA_REVISION,
      state: { kind: "done", label: "None found" },
      summary: "Stored, decoded and processed",
    },
    {
      metadataRevision: IMAGE_METADATA_REVISION,
      pendingJob: true,
      state: { kind: "done", label: "None found" },
      summary: "Image checks or processing pending",
    },
    {
      storageStatus: null,
      contentType: "application/pdf",
      state: { kind: "skipped", label: "Not applicable" },
      summary: "Image checks or processing pending",
    },
    {
      metadataRevision: null,
      metadataOutcome: "extraction_failed",
      state: { kind: "warning", label: "extraction failed" },
      summary: "Metadata extraction failed",
    },
  ])(
    "reports metadata as $state.label",
    async ({ summary, state, ...input }) => {
      const { report } = await readReport(input);
      expect({
        summary: report.operator?.summary,
        metadata: report.blocks
          .flatMap((block) => (block.kind === "records" ? block.rows : []))
          .find((row) => row.key === "metadata")?.state,
      }).toEqual({ summary, metadata: state });
    },
  );

  it("checks attachment row and owning entity liveness", async () => {
    const { queries } = await readReport({});
    const query = queries.find((statement) =>
      statement.includes('JOIN "Entity" e'),
    );
    expect(query).toMatch(/"a"\."deletedAt" IS NULL/i);
    expect(query).toMatch(/"e"\."deletedAt" IS NULL/i);
  });
});
