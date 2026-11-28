import { buildActorContext } from "@cubby/schemas/context";
import { backgroundWork } from "@cubby/schemas/kernel/background-work";
import { needsYouPage } from "@cubby/schemas/kernel/work";
import { testUserId } from "@cubby/schemas/testing";
import { eq, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test-setup";
import { describe, expect, it } from "vitest";
import { z } from "zod";

import { fieldAsk } from "~/server/ai/fields/ask";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers";
import { ask, askScope, scopeDirty } from "~/server/db/kernel-schema";
import { kernelPass } from "~/server/db/kernel-schema";
import { scopeState } from "~/server/db/kernel-schema";
import { run } from "~/server/db/schema";
import { ensureRun } from "~/server/domains/run/repo/ensure-run";
import { readBackgroundWork } from "~/server/domains/work/repo/background-work-read";
import { requireActor } from "~/server/http/request-context";
import { createMcpServer } from "~/server/mcp/server";
import { callMcpTool } from "~/server/testing/mcp-test-utils";
import {
  createProductIdentityFixture,
  makeProductInput,
} from "~/server/testing/repo.fixtures";
import { createTestRequestContext } from "~/server/testing/request-context";

// The boundary exposes the kernel's member gaps, not a second queue projection.
describe("machinery.needsYou MCP read", () => {
  const ctx = withTestDb("mcp");

  it("pages public records with member gaps and their offered actions", async () => {
    const products = await Promise.all(
      ["first", "second", "automatic"].map((name) =>
        createProductIdentityFixture(
          ctx.db,
          makeProductInput({ name: `Synthetic ${name} gap product` }),
          ctx.actor,
        ),
      ),
    );
    for (const [index, product] of products.entries()) {
      const gap = {
        kind: "decision" as const,
        input: `Synthetic choice ${index}`,
        actor: index < 2 ? "you" : "cubby",
        since: `2026-01-0${index + 1}T00:00:00.000Z`,
        until: null,
        inputHash: null,
        actions: [
          {
            channel: "assignment" as const,
            kind: "none" as const,
            subject: `product:${product.entityId}`,
            field: "description",
            label: "Leave empty",
          },
        ],
      };
      await getDb(ctx.db)
        .insert(scopeState)
        .values({
          scopeKind: "fields",
          scopeKey: `product:${product.entityId}`,
          version: 1,
          rules: "synthetic-member-gap",
          stage: index < 2 ? "needs_you" : "waiting",
          gaps: [gap],
        })
        .onConflictDoUpdate({
          target: [scopeState.scopeKind, scopeState.scopeKey],
          set: { gaps: [gap], stage: index < 2 ? "needs_you" : "waiting" },
        });
    }
    const read = async (cursor?: string) => {
      const response = await callMcpTool(
        createMcpServer(),
        "machinery_read",
        {
          action: "needs_you",
          pageSize: 1,
          ...(cursor ? { cursor } : {}),
          resultDetail: "full",
        },
        requireActor(
          createTestRequestContext(ctx.db, {
            auth: { userId: ctx.actor.userId },
          }),
        ),
        {},
      );
      expect(response.isError).not.toBe(true);
      return needsYouPage
        .extend({ nextCursor: z.string().nullable() })
        .parse(response.structuredContent);
    };
    const first = await read();
    expect(first.nextCursor).toEqual(expect.any(String));
    const second = await read(first.nextCursor ?? "");
    expect(first.count).toBe(2);
    expect(second.count).toBe(2);
    expect(first.items).toEqual([
      expect.objectContaining({
        entity: "product",
        shortcode: products[0]?.id,
        stage: "needs_you",
        firstGap: "Synthetic choice 0",
        actions: [expect.objectContaining({ label: "Leave empty" })],
      }),
    ]);
    expect(second.items.map((item) => item.shortcode)).toEqual([
      products[1]?.id,
    ]);
    expect((await read(second.nextCursor ?? "")).items).toEqual([]);
  });
});

describe("machinery.backgroundWork MCP read", () => {
  const ctx = withTestDb("mcp");

  it("pages work metadata without touching the queue and filters Run ownership before counting", async () => {
    const runId = await ensureRun(ctx.db, ctx.actor, {
      purpose: "ai_suggest",
      trigger: "manual",
      execution: false,
    });
    const [owner] = await getDb(ctx.db)
      .select()
      .from(run)
      .where(eq(run.id, runId));
    if (!owner) throw new Error("Synthetic Run missing");
    await getDb(ctx.db)
      .insert(kernelPass)
      .values([
        {
          name: "run.execute",
          key: "synthetic-owned",
          runId,
          cursor: { secret: "synthetic-private-cursor" },
        },
        {
          name: "purchase.discovery",
          key: "synthetic-routine",
          availableAt: new Date("2099-01-01T00:00:00.000Z"),
        },
      ]);
    const before = await getDb(ctx.db).select().from(kernelPass);
    const response = await callMcpTool(
      createMcpServer(),
      "machinery_read",
      {
        action: "background_work",
        pageSize: 1,
        resultDetail: "full",
      },
      requireActor(
        createTestRequestContext(ctx.db, {
          auth: { userId: ctx.actor.userId },
        }),
      ),
      {},
    );
    expect(response.isError).not.toBe(true);
    const pageSchema = backgroundWork.extend({
      nextCursor: z.string().nullable(),
    });
    const first = pageSchema.parse(response.structuredContent);
    expect(first.items).toHaveLength(1);
    expect(first.count).toBeGreaterThanOrEqual(2);
    expect(first.nextCursor).toEqual(expect.any(String));
    const next = await callMcpTool(
      createMcpServer(),
      "machinery_read",
      {
        action: "background_work",
        pageSize: 1,
        cursor: first.nextCursor,
        resultDetail: "full",
      },
      requireActor(
        createTestRequestContext(ctx.db, {
          auth: { userId: ctx.actor.userId },
        }),
      ),
      {},
    );
    const second = pageSchema.parse(next.structuredContent);
    expect(second.items[0]?.id).not.toBe(first.items[0]?.id);
    expect(second.count).toBe(first.count);
    expect(JSON.stringify(first)).not.toContain("synthetic-private-cursor");
    expect(JSON.stringify(first)).not.toContain("synthetic-owned");
    const other = await readBackgroundWork(
      ctx.db,
      buildActorContext(testUserId("synthetic-other-member"), "mcp"),
      {},
    );
    expect(other.count).toBe(first.count - 1);
    expect(other.items.some((item) => item.run?.id === owner.shortcode)).toBe(
      false,
    );
    expect(await getDb(ctx.db).select().from(kernelPass)).toEqual(before);
  });

  it("hides private scopes and orphan asks, selects a visible mixed requester, and reports closed-window waits", async () => {
    const party = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic unresolved private owner",
      kind: "member",
    });
    const email = await insertFieldsFixture(ctx.db, "email", {
      ledgerPartyId: party.id,
      mailboxId: "synthetic-private-mailbox",
      messageId: "synthetic-private-message",
      checksum: "synthetic-private-checksum",
      status: "excluded",
      classification: "unrelated",
      classificationVersion: "synthetic",
    });
    const product = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic shared target" }),
      ctx.actor,
    );
    const privateKey = email.id;
    const publicKey = `product:${product.entityId}`;
    await getDb(ctx.db)
      .insert(scopeDirty)
      .values({
        scopeKind: "emailState",
        scopeKey: privateKey,
        lane: "money",
        reason: "synthetic",
      })
      .onConflictDoNothing();
    const inserted = await getDb(ctx.db)
      .insert(ask)
      .values([
        {
          feature: fieldAsk.feature,
          producer: "model",
          promptVersion: fieldAsk.promptVersion,
          inputHash: "synthetic-hidden-ask",
          input: { secret: "synthetic-private-payload" },
          state: "unknown",
        },
        {
          feature: fieldAsk.feature,
          producer: "model",
          promptVersion: fieldAsk.promptVersion,
          inputHash: "synthetic-mixed-ask",
          input: {},
          state: "unknown",
        },
        {
          feature: fieldAsk.feature,
          producer: "model",
          promptVersion: fieldAsk.promptVersion,
          inputHash: "synthetic-orphan-ask",
          input: {},
          state: "unknown",
        },
      ])
      .returning({ id: ask.id });
    const hidden = inserted[0];
    const mixed = inserted[1];
    if (!hidden || !mixed) throw new Error("Synthetic Asks missing");
    await getDb(ctx.db)
      .insert(askScope)
      .values([
        { askId: hidden.id, scopeKind: "emailState", scopeKey: privateKey },
        { askId: mixed.id, scopeKind: "emailState", scopeKey: privateKey },
        { askId: mixed.id, scopeKind: "fields", scopeKey: publicKey },
      ]);
    await getDb(ctx.db)
      .insert(kernelPass)
      .values([
        {
          name: "purchase.discovery",
          key: "synthetic-active",
          claimToken: crypto.randomUUID(),
          claimDeadline: new Date("2026-11-28T20:05:00Z"),
        },
        { name: "purchase.discovery", key: "synthetic-window-wait" },
        {
          name: "purchase.discovery",
          key: "synthetic-dependency-wait",
          waitCause: "in_flight",
        },
      ]);
    await getDb(ctx.db).execute(
      sql`UPDATE "Pass" SET "availableAt"='infinity'::timestamp WHERE key='synthetic-dependency-wait'`,
    );
    const snapshot = await readBackgroundWork(
      ctx.db,
      ctx.actor,
      {},
      new Date("2026-11-28T20:00:00Z"),
    );
    expect(snapshot.schedule.current).toBeNull();
    expect(snapshot.schedule.next.start).toBe("2026-11-29T03:00:00.000Z");
    expect(snapshot.items.some((item) => item.state === "active")).toBe(true);
    expect(
      snapshot.items.some(
        (item) =>
          item.reason === "Waiting for a routine work window" &&
          item.eligibleAt === snapshot.schedule.next.start,
      ),
    ).toBe(true);
    expect(
      snapshot.items.some(
        (item) =>
          item.reason === "Waiting for in flight" && item.eligibleAt === null,
      ),
    ).toBe(true);
    const visibleAsks = snapshot.items.filter((item) => item.kind === "ask");
    expect(visibleAsks).toHaveLength(1);
    expect(visibleAsks[0]?.record).toEqual({
      entity: "product",
      id: product.id,
    });
    expect(visibleAsks[0]?.reason).toContain("unknown outcome");
    expect(
      snapshot.items.some((item) => item.record?.id === email.shortcode),
    ).toBe(false);
    expect(JSON.stringify(snapshot)).not.toContain("synthetic-private");
    expect(
      snapshot.items.some((item) => item.record === null && item.run === null),
    ).toBe(true);
  });
});
