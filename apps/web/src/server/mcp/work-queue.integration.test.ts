import { buildActorContext } from "@cubby/schemas/context";
import { userId } from "@cubby/schemas/identifiers";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { ensureRun } from "~/domains/run/server/repo/ensure-run";
import { workQueueContract } from "~/domains/work-queue/work-queue.contract";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { user } from "~/server/db/auth.schema";
import { getDb } from "~/server/db/helpers/core";
import { systemPrincipal } from "~/server/http/authenticate";
import { requireActor } from "~/server/http/request-context";
import { loadOperationHandler } from "~/server/operation-runtime/operation-handlers.server";
import { callMcpTool } from "~/server/testing/mcp-test-utils";
import { publishQualityFixtures } from "~/server/testing/quality.fixtures";
import { createTestRequestContext } from "~/server/testing/request-context";

import { createMcpServer } from "./server";

describe("Work causes MCP", () => {
  const ctx = withTestDb("mcp");

  it("pages the member's record checks and excludes them from another member's Work", async () => {
    const owner = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic Work owner",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const otherUserId = userId.parse("synthetic-other-work-user");
    await getDb(ctx.db).insert(user).values({
      id: otherUserId,
      name: "Synthetic other Work member",
      email: "other-work@example.test",
    });
    await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic other Work member",
      kind: "member",
      userId: otherUserId,
    });
    const accounts = [];
    for (const name of ["Synthetic store A", "Synthetic store B"]) {
      const vendor = await insertFieldsFixture(ctx.db, "vendor", { name });
      accounts.push(
        await insertFieldsFixture(ctx.db, "vendorAccount", {
          vendorId: vendor.id,
          ledgerPartyId: owner.id,
        }),
      );
    }
    await publishQualityFixtures(ctx.db, "vendorAccount");

    const read = (
      input: {
        reason?: string;
        cause?: string;
        cursor?: string;
        pageSize?: number;
      },
      actor = buildActorContext(ctx.actor.userId, "mcp", {
        oauthClientId: "synthetic-client",
        agentId: "member-session:synthetic-client",
      }),
    ) =>
      callMcpTool(
        createMcpServer(),
        "activity_read",
        { action: "causes", input },
        {
          ...requireActor(
            createTestRequestContext(ctx.db, {
              auth: { userId: actor.userId },
            }),
          ),
          actorContext: actor,
        },
      );
    const output = workQueueContract.ops.causes.output;
    // A summary can have no record rows at all and still need a next page.
    const raw = (await read({})).structuredContent;
    // The portal can truncate a response before nextCursor if every page
    // repeats the full dictionary of reasons from unrelated sources.
    expect(raw).not.toHaveProperty("reasons");
    const overview = output.parse(raw);
    expect(overview.nextCursor).toBeTruthy();
    expect(overview.totalCount).toBeUndefined();
    const allKeys = new Set<string>();
    let part = overview;
    for (let n = 0; n < 60; n++) {
      for (const group of part.causes) {
        expect(allKeys.has(group.key)).toBe(false);
        allKeys.add(group.key);
      }
      if (!part.nextCursor) break;
      part = output.parse(
        (await read({ cursor: part.nextCursor })).structuredContent,
      );
      expect(part.totalCount).toBeUndefined();
    }
    expect(part.nextCursor).toBeNull();
    expect(
      (
        await read(
          { cursor: overview.nextCursor! },
          buildActorContext(otherUserId, "mcp"),
        )
      ).isError,
    ).toBe(true);
    const filter = { reason: "vendoraccount_display_image" };
    const summary = output.parse((await read(filter)).structuredContent);
    expect(summary.causes).toHaveLength(1);
    const [group] = summary.causes;
    if (!group) throw new Error("Work cause missing");
    expect(allKeys.has(group.key)).toBe(true);
    expect(group).toMatchObject({
      count: 2,
      types: [{ entity: "vendorAccount", count: 2 }],
    });

    const page = { ...filter, cause: group.key, pageSize: 1 };
    const detail = (await read(page)).structuredContent;
    expect(detail).not.toHaveProperty("reasons");
    const first = output.parse(detail);
    expect(first.items[0]?.gaps).toContainEqual({
      check: "vendoraccount_display_image",
      message: expect.any(String),
    });
    expect(first.items).toMatchObject([
      { entity: "vendorAccount", displayImages: [] },
    ]);
    expect(first.items[0]?.assessments).toEqual(
      expect.arrayContaining([
        { check: "vendoraccount_display_image", state: "unresolved" },
        { check: "vendor_account_vendor", state: "passed" },
        { check: "vendor_account_member", state: "passed" },
      ]),
    );
    if (!first.nextCursor) throw new Error("Work continuation missing");
    const continuation = { ...page, cursor: first.nextCursor };
    const second = output.parse((await read(continuation)).structuredContent);
    expect(second.items).toMatchObject([
      { entity: "vendorAccount", displayImages: [] },
    ]);
    expect(second.nextCursor).toBeNull();
    expect(
      new Set([...first.items, ...second.items].map((row) => row.id)),
    ).toEqual(new Set(accounts.map((account) => account.shortcode)));

    const other = buildActorContext(otherUserId, "mcp");
    expect(
      output.parse((await read(filter, other)).structuredContent).causes,
    ).toEqual([]);
    expect(
      output.parse((await read(page, other)).structuredContent).items,
    ).toEqual([]);
    expect((await read(continuation, other)).isError).toBe(true);
    const agent = buildActorContext(ctx.actor.userId, "mcp", {
      agentId: "member-pi:synthetic-work-session",
    });
    expect((await read(filter, agent)).isError).toBe(true);
    const runId = await ensureRun(ctx.db, ctx.actor, {
      purpose: "mail_import",
      trigger: "manual",
    });
    for (const attribution of [
      { agentId: "member-session:other-client" },
      { agentId: "member-session:synthetic-client", runId },
    ]) {
      const blocked = buildActorContext(ctx.actor.userId, "mcp", {
        oauthClientId: "synthetic-client",
        ...attribution,
      });
      expect((await read(filter, blocked)).isError).toBe(true);
    }
  });
});

describe("Standing rule authority", () => {
  const ctx = withTestDb("mcp");

  it("refuses a delegated Run before removing the member's standing answer", async () => {
    await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic standing-rule member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const target = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic standing-rule Vendor",
      aliases: ["Synthetic statement alias"],
    });
    const request = {
      headers: new Headers(),
      signal: new AbortController().signal,
      principal: {
        ...systemPrincipal(
          requireActor(
            createTestRequestContext(ctx.db, {
              auth: { userId: ctx.actor.userId },
            }),
          ),
        ),
        channel: "browser" as const,
        credential: "cookie" as const,
      },
    };
    const list = await loadOperationHandler("workQueue.standingRules");
    const visible = await list({ data: {}, request });
    if (!visible.ok) throw new Error("Standing rules unavailable to member");
    const { rules } = workQueueContract.ops.standingRules.output.parse(
      visible.data,
    );
    const rule = rules.find((row) => row.target === target.shortcode);
    if (!rule) throw new Error("Standing Vendor alias missing");
    const runId = await ensureRun(ctx.db, ctx.actor, {
      purpose: "mail_import",
      trigger: "manual",
    });
    const remove = await loadOperationHandler("workQueue.removeStandingRule");
    const ref = { entity: rule.entity, target: rule.target, key: rule.key };
    const blocked = await remove({
      data: ref,
      request: {
        ...request,
        principal: {
          ...request.principal,
          context: {
            ...request.principal.context,
            actorContext: buildActorContext(ctx.actor.userId, "mcp", { runId }),
          },
        },
      },
    });
    expect(blocked).toMatchObject({
      ok: false,
      error: { reason: "HOUSEHOLD_MEMBER_REQUIRED" },
    });
    const removed = await remove({ data: ref, request });
    expect(removed).toMatchObject({ ok: true, data: { removed: true } });
    const repeated = await remove({ data: ref, request });
    expect(repeated).toMatchObject({ ok: true, data: { removed: false } });
  });
});
