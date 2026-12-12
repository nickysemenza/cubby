import { and, isNotNull, sql } from "drizzle-orm";
import { describe, expect, it, vi } from "vite-plus/test";

import { taskRepositoryReadSchema } from "~/entity/generated/entity-schema-bindings.task.gen";
import { task } from "~/server/db/schema";
import { renderWhereSql } from "~/server/testing/mock-db";

import { ListContext } from "./field-compiler";
import { listScaffold, type NestedListScaffold } from "./list";

describe("listScaffold", () => {
  const nestedContext = vi.fn(async () => ListContext.empty);
  const projects: NestedListScaffold<"project"> = {
    entity: "project",
    context: nestedContext,
    hasResultFilters: () => false,
    matchingIds: () =>
      sql`(SELECT "Project"."id" FROM "Project" WHERE "Project"."name" = 'Stub scope')`,
  };
  const scaffold = listScaffold("task", task, {
    readSchema: taskRepositoryReadSchema,
    derived: {
      effectiveTrade: sql`NULL`,
      effectiveDueDate: sql`NULL`,
      completion: sql`NULL`,
      topLevel: sql`true`,
    },
    scopes: { projectScope: () => projects },
  });

  // Plan §10: a related scope runs the target list's prepares, so a list
  // that does not set the scope must never load them.
  it("prepares a related scope's list only when the request sets it", async () => {
    // SAFETY: no stubbed field prepares, so the database is never read.
    const db = {} as never;
    nestedContext.mockClear();
    await scaffold.context(db, {
      filters: { status: "done" },
      projection: ["id"],
    });
    expect(nestedContext).not.toHaveBeenCalled();
    await scaffold.context(db, {
      filters: { projectScope: { kind: ["garden"] } },
      projection: ["id"],
    });
    expect(nestedContext).toHaveBeenCalledExactlyOnceWith(db, {
      filters: { kind: ["garden"] },
      readIntent: "count",
    });
  });

  it("matches a related scope through its declared path", () => {
    const rendered = renderWhereSql(
      scaffold.where({ projectScope: { kind: ["garden"] } }),
    );
    expect(rendered).toContain("EXISTS");
    expect(rendered).toContain(`"Project"."name" = 'Stub scope'`);
    expect(renderWhereSql(scaffold.where({}))).not.toContain("Stub scope");
  });

  describe("where", () => {
    it("applies a declared stored predicate (task.status)", () => {
      expect(renderWhereSql(scaffold.where({ status: "done" }))).toContain(
        '"status"',
      );
    });

    it("intersects the uncapped SearchDocument eligibility predicate with the scoped list", () => {
      const sql = renderWhereSql(
        and(
          scaffold.where({ searchQuery: "short task" }),
          isNotNull(task.name),
        ),
      );
      expect(sql).toContain('"SearchDocument"');
      expect(sql).toContain('"entityKind"');
      expect(sql).toContain('"name"');
      // Counts and later offset pages must see every lexical hit, unlike the
      // intentionally capped global-command candidate query.
      expect(sql).not.toContain("LIMIT");
    });
  });

  describe("orderBy", () => {
    it("falls back to the id tie-breaker with no sorts requested", () => {
      const clauses = scaffold.orderBy([]);
      expect(clauses.length).toBeGreaterThan(0);
      expect(renderWhereSql(clauses.at(-1))).toContain('"id"');
    });

    it("orders by a field from the generated sort roster", () => {
      const clauses = scaffold.orderBy([{ orderBy: "name", direction: "asc" }]);
      expect(clauses.some((c) => renderWhereSql(c)?.includes('"name"'))).toBe(
        true,
      );
    });

    it("uses relevance, source edit time, and shortcode only when search has no explicit sort", () => {
      const clauses = scaffold.orderBy([], undefined, {
        searchQuery: "short task",
      });
      expect(renderWhereSql(clauses[0])).toContain('"SearchDocument"');
      expect(renderWhereSql(clauses[1])).toContain('"updatedAt"');
      expect(renderWhereSql(clauses[2])).toContain('"shortcode"');
    });

    it("keeps an explicit sort authoritative and uses shortcode before the private id", () => {
      const clauses = scaffold.orderBy(
        [{ orderBy: "name", direction: "asc" }],
        undefined,
        { searchQuery: "short task" },
      );
      expect(renderWhereSql(clauses.at(-2))).toContain('"shortcode"');
      expect(renderWhereSql(clauses.at(-1))).toContain('"id"');
    });
  });

  describe("page", () => {
    it("converts pageIndex/pageSize into take/skip", () => {
      expect(scaffold.page({ pageIndex: 2, pageSize: 25 })).toEqual({
        take: 25,
        skip: 50,
      });
    });
  });
});
