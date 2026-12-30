import { entitySchema } from "@cubby/schemas/entity";
import { sql } from "drizzle-orm";
import { createRepoIdentity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";
import { z } from "zod";

import { attachExistingImageToEntity } from "~/domains/image/server/repo/image";
import { recordPrice } from "~/domains/price/server/repo/price";
import { updateProduct } from "~/domains/product/server/repo/crud";
import { expireStaleRunsPage } from "~/domains/purchase-import/server/operations/run-review";
import {
  completeMemberSessionAssignment,
  readMemberSession,
  startMemberSession,
} from "~/domains/run/server/repo/member-session";
import { memberRecordStillOwed } from "~/domains/work/server/service/member-record-work";
import { readResearchBasis } from "~/server/ai/fields/research-record";
import { getDb } from "~/server/db/helpers/core";
import { setDataException } from "~/server/generic/data-quality/repo/exceptions";
import { insertWithShortcode } from "~/server/generic/shortcode/repo/shortcode-utils";
import { systemPrincipal } from "~/server/http/authenticate";
import { requireActor } from "~/server/http/request-context";
import { createMcpServer } from "~/server/mcp/server";
import { createOperationDispatch } from "~/server/operation-runtime/operation-dispatch.server";
import { callMcpTool, listMcpTools } from "~/server/testing/mcp-test-utils";
import {
  createImageFixture,
  createInventoryFixture,
  createLocationFixture,
  createProductIdentityFixture,
  makeLocationInput,
  makeProductInput,
} from "~/server/testing/repo.fixtures";
import { createTestRequestContext } from "~/server/testing/request-context";

describe("Member sessions (lightweight batch provenance & direct MCP edits)", () => {
  const ctx = withTestDb();

  it("allows concurrent lightweight batch Runs without leases or receipt checks, and expires only after the 2-hour inactivity cutoff", async () => {
    const vendor = await createRepoIdentity(ctx, "vendor", {
      name: "Synthetic session vendor",
      orderEvidence: "receipt_only",
    });
    const id = vendor.output.id;
    const [first, second] = await Promise.all([
      startMemberSession(ctx.db, ctx.actor, [id]),
      startMemberSession(ctx.db, ctx.actor, [id]),
    ]);
    expect(
      (await readMemberSession(ctx.db, ctx.actor, first.run)).assignments,
    ).toEqual([{ record: id, state: "active" }]);

    // No 30-minute lease expiry: still active after 31 minutes.
    const thirtyOneMin = new Date(Date.now() + 31 * 60_000);
    await expireStaleRunsPage(ctx.db, thirtyOneMin);
    expect(
      (await readMemberSession(ctx.db, ctx.actor, first.run)).assignments,
    ).toEqual([{ record: id, state: "active" }]);

    // Remaining work still blocks completion.
    await expect(
      completeMemberSessionAssignment(
        ctx.db,
        ctx.actor,
        first.run,
        id,
        async () => true,
      ),
    ).rejects.toThrow(/remaining Agent work/);

    // Once no work remains, completion succeeds without requiring a separate RunOperation receipt.
    expect(
      await completeMemberSessionAssignment(
        ctx.db,
        ctx.actor,
        first.run,
        id,
        async () => false,
      ),
    ).toEqual({ completed: true, runCompleted: true });
    expect(
      (await readMemberSession(ctx.db, ctx.actor, first.run)).assignments,
    ).toEqual([{ record: id, state: "completed" }]);

    // Standard 2-hour inactivity sweep marks the untouched second Run stale ("released").
    await expireStaleRunsPage(ctx.db, new Date(Date.now() + 125 * 60_000));
    expect(
      (await readMemberSession(ctx.db, ctx.actor, second.run)).assignments,
    ).toEqual([{ record: id, state: "released" }]);
  });

  it.each(["api", "mcp"] as const)(
    "records field research via %s and applies a direct data exception without a Member session",
    async (channel) => {
      const vendor = await createRepoIdentity(ctx, "vendor", {
        name: "Synthetic direct research vendor",
        website: null,
      });
      const id = vendor.output.id;
      const target = {
        entity: "vendor" as const,
        id,
        field: "itemizationExpectation",
      };
      const basis = await readResearchBasis(ctx.db, target);
      const context = requireActor(
        createTestRequestContext(ctx.db, {
          auth: { userId: ctx.actor.userId },
        }),
      );
      const session = {
        ...context,
        headers: new Headers({
          "idempotency-key": "synthetic-direct-research",
        }),
        actorContext: {
          ...ctx.actor,
          channel,
          agentId: "member-session:synthetic-direct",
          oauthClientId: channel === "mcp" ? "synthetic-direct" : null,
        },
      };
      const http = createOperationDispatch({
        authenticate: async () =>
          systemPrincipal(session, { channel: "cli", credential: "api-key" }),
      }).handleOperationRequest;
      const callHttp = async (operation: string, input: unknown) => {
        const response = await http(
          new Request(`https://cubby.example/api/operations/${operation}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ operation, input }),
          }),
        );
        const body: unknown = await response.json();
        expect(response.status).toBe(200);
        return body;
      };
      const input = {
        ...target,
        basis: basis.basis,
        value: "required",
        confidence: 0.9,
        sources: [
          {
            url: "https://synthetic.example.test",
            note: "Synthetic official site",
          },
        ],
        model: "synthetic",
      };
      const { tools } = await listMcpTools(createMcpServer(), session, {});
      const wireTools = JSON.stringify(tools);
      expect(await callHttp("mcp.listTools", null)).toMatchObject({
        ok: true,
        data: { tools: JSON.parse(wireTools) },
      });
      const writeHttp = async () =>
        z
          .object({ ok: z.literal(true), data: z.unknown() })
          .parse(await callHttp("fieldAuthority.research", input)).data;
      const writeMcp = async () => {
        const result = await callMcpTool(
          createMcpServer(),
          "field_authority",
          { action: "research", input },
          session,
        );
        if (result.isError) throw new Error(JSON.stringify(result.content));
        return result.structuredContent;
      };
      const [first, replay] =
        channel === "api" ? [writeHttp, writeMcp] : [writeMcp, writeHttp];
      const recorded = await first();
      expect(recorded).toMatchObject({ status: "recorded" });
      expect(await replay()).toEqual(recorded);

      // Direct member MCP research wait succeeds with checkedAt and no Member session Run.
      const product = await createProductIdentityFixture(
        ctx.db,
        makeProductInput({ name: "Synthetic direct research product" }),
        ctx.actor,
      );
      const {
        rows: [clock],
      } = await getDb(ctx.db).execute<{ time: string }>(
        sql`SELECT clock_timestamp()::text AS time`,
      );
      await setDataException(
        ctx.db,
        {
          entityId: product.id,
          check: "product_brand",
          reason: "research_unresolvable",
          note: "Checked synthetic catalogs with no brand listing.",
          checkedAt: new Date(clock!.time).toISOString(),
        },
        session.actorContext,
      );
    },
  );

  it("completes settled Products without conversion snapshots and still rejects remaining work", async () => {
    const member = await insertWithShortcode(ctx.db, "ledgerParty", {
      kind: "member",
      name: "Synthetic session member",
      userId: ctx.actor.userId,
    });
    const brand = await createRepoIdentity(ctx, "vendor", {
      name: "Synthetic verified brand",
    });
    const category = await createRepoIdentity(ctx, "productCategory", {
      name: "Synthetic verified category",
    });
    const shelf = await createLocationFixture(
      ctx.db,
      makeLocationInput({ name: "Synthetic session shelf" }),
      ctx.actor,
    );
    const product = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic unrefreshed product" }),
      ctx.actor,
    );
    await createInventoryFixture(
      ctx.db,
      {
        productId: product.id,
        locationId: shelf.id,
        amount: { value: 1, unit: "each" },
        placement: "stock",
      },
      ctx.actor,
    );
    const cover = await createImageFixture(ctx.db, "synthetic-verified-cover");
    const stillOwed = (db: typeof ctx.db, id: string) =>
      memberRecordStillOwed(db, {
        actor: ctx.actor,
        id,
        memberPartyId: member.id,
      });
    const session = await startMemberSession(ctx.db, ctx.actor, [product.id]);

    // Verify image, brand, and identifier while leaving product_category open:
    // real remaining Agent work still refuses completion.
    await updateProduct(
      ctx.db,
      product.entityId,
      { brandId: brand.output.id, model: "SYN-4200" },
      ctx.actor,
    );
    await attachExistingImageToEntity(
      ctx.db,
      { targetId: product.id, imageId: cover.shortcode },
      ctx.actor,
    );
    await expect(
      completeMemberSessionAssignment(
        ctx.db,
        ctx.actor,
        session.run,
        product.id,
        stillOwed,
      ),
    ).rejects.toThrow(/no remaining Agent work/);

    // Catalog research alone leaves a stocked Product's acquisition and price open.
    await updateProduct(
      ctx.db,
      product.entityId,
      { categoryId: category.entityId },
      ctx.actor,
    );
    expect(await stillOwed(ctx.db, product.id)).toBe(true);
    // Recording a gift and saved Price settles both without conversion snapshots.
    await updateProduct(
      ctx.db,
      product.entityId,
      { acquisitionOrigin: "gift" },
      ctx.actor,
    );
    await recordPrice(
      ctx.db,
      {
        productId: product.id,
        vendorId: null,
        seenOn: "2026-04-01",
        price: 12,
        amount: { value: 1, unit: "each" },
        estimated: false,
        sourceUrl: null,
        note: "Gift value",
      },
      ctx.actor,
    );
    expect(
      await completeMemberSessionAssignment(
        ctx.db,
        ctx.actor,
        session.run,
        product.id,
        stillOwed,
      ),
    ).toEqual({ completed: true, runCompleted: true });
    const [publishedSnapshot] = await getDb(ctx.db).execute<{ id: string }>(
      sql`SELECT "entityId"::text AS id FROM "QualitySnapshot"
        WHERE "entityId" = ${product.entityId} AND kind = ${entitySchema.enum.product}`,
      "objects",
    );
    expect(publishedSnapshot?.id).toBe(product.entityId);
  });
});
