import {
  dataExceptionReason,
  dataQualityStatus,
  relatedDataQualityEntities,
  scoredEntities,
} from "@cubby/schemas/data-quality";
import { getTableName, type SQL } from "drizzle-orm";
import { alias, PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";

import { product } from "~/server/db/schema";

import { storedEntryFor } from "./entry";
import {
  checksOf,
  dataQualityFilterPredicates,
  dataQualitySortResolver,
  filterableChecks,
  gapCondition,
  relatedGapCondition,
  gapCountSql,
  statusCondition,
  statusSql,
} from "./sql";

const dialect = new PgDialect();
const render = (condition: SQL) => dialect.sqlToQuery(condition).sql;

/**
 * True when the whole expression sits inside ONE outer paren pair — i.e. the
 * opening paren's partner is the final character. `(a) AND (b)` is balanced but
 * NOT grouped, and that is precisely the shape that breaks under `NOT`.
 */
const isSingleGroup = (condition: SQL): boolean => {
  const rendered = render(condition).trim();
  if (!rendered.startsWith("(")) return false;
  let depth = 0;
  for (let i = 0; i < rendered.length; i++) {
    if (rendered[i] === "(") depth++;
    else if (rendered[i] === ")") {
      depth--;
      if (depth === 0) return i === rendered.length - 1;
    }
  }
  return false;
};

/**
 * ⚠️ REGRESSION GUARD for a SQL operator-precedence bug that silently emptied a
 * worklist. A gap builder once returned a bare `scope AND missing AND NOT
 * exception`; the needs-data builder embeds it as `NOT <that>`, where `NOT`
 * binds tighter than `AND` and so applied to `scope` alone — a contradiction
 * that matched ZERO products while 1,193 real gaps existed. `dataStatus:
 * "complete"` is `NOT <anyGap>` and broke the same way.
 *
 * Every builder is embedded under `NOT` or inside a larger boolean tree by at
 * least one caller, so each must render as ONE parenthesized group. Asserted
 * on the rendered SQL because the bug is invisible in the TypeScript. Iterates
 * the registry so a newly declared entity or check is covered automatically.
 */
describe("data-quality predicate grouping", () => {
  const builders = scoredEntities.flatMap((entity) => [
    ...dataQualityStatus.options.map(
      (status) =>
        [
          `statusCondition(${entity}, ${status})`,
          () => statusCondition(entity, status),
        ] as const,
    ),
    [`gapCountSql(${entity})`, () => gapCountSql(entity)] as const,
    [`statusSql(${entity})`, () => statusSql(entity)] as const,
    ...checksOf(entity).map(
      (check) =>
        [
          `gapCondition(${entity}, ${check})`,
          () => gapCondition(entity, check),
        ] as const,
    ),
    ...relatedDataQualityEntities[entity].flatMap((related) =>
      checksOf(related).map(
        (check) =>
          [
            `relatedGapCondition(${entity}, ${check})`,
            () => relatedGapCondition(entity, check),
          ] as const,
      ),
    ),
  ]);

  it.each(builders)(
    "%s renders as a single parenthesized group",
    (_, build) => {
      expect(isSingleGroup(build())).toBe(true);
    },
  );
});

/** Check coverage is typed by `defineStoredEntityChecks`; links come from the manifest. */
describe("data-quality registry", () => {
  it.each(scoredEntities)(
    "%s binds exactly its declared roll-ups",
    (entity) => {
      const entry = storedEntryFor(entity);
      expect(entry.entity).toBe(entity);
      expect(
        Object.entries(entry.related ?? {})
          .filter(([, link]) => !link.detailOnly)
          .map(([target]) => target)
          .sort(),
      ).toEqual([...relatedDataQualityEntities[entity]].sort());
    },
  );
});

/**
 * List reads never re-run check or waiver SQL: gaps and status come only from
 * published rows through primary-key lookups.
 */
describe("gaps and status read only published quality rows", () => {
  it.each([
    ["gapCountSql", gapCountSql],
    ["statusSql", statusSql],
    [
      "statusCondition",
      (entity: "vendor") => statusCondition(entity, "complete"),
    ],
  ] as const)("%s", (_, build) => {
    const sources = [...render(build("vendor")).matchAll(/FROM "(\w+)"/gu)].map(
      ([, table]) => table,
    );
    expect(sources.length).toBeGreaterThan(0);
    expect(sources.every((table) => table === "QualitySnapshot")).toBe(true);
  });

  it("sorts unassessed records after every assessed record", () => {
    for (const direction of ["asc", "desc"]) {
      const [order] = dataQualitySortResolver(
        "product",
        product,
      )({
        orderBy: "dataQuality",
        direction,
      })!;
      expect(render(order!)).toMatch(/ NULLS LAST$/);
    }
  });
});

describe("aliased evaluation", () => {
  it("renders a related row's check against the alias, not the base table", () => {
    const related = alias(product, "dq_r");
    const rendered = render(gapCondition("product", "product_brand", related));
    expect(rendered).toContain('"dq_r"."id"');
    expect(rendered).toContain('"QualitySnapshot"');
    expect(rendered).not.toContain('"Product"."brandId"');
    expect(getTableName(related)).toBe("dq_r");
  });

  it("rolls a related check up through the owner's link predicate", () => {
    const rendered = render(relatedGapCondition("purchase", "product_image"));
    expect(rendered).toContain('JOIN "Product" p');
    expect(rendered).toContain('line."purchaseId" = "Purchase"."id"');
  });
});

describe("purchase import expectations", () => {
  it("uses check inputs, not target timestamps, to keep an exception active", () => {
    const productSql = render(gapCondition("product", "product_brand"));
    const purchaseSql = render(gapCondition("purchase", "paperwork_mismatch"));
    expect(productSql).toContain('"QualitySnapshot"');
    expect(productSql).not.toContain("to_jsonb");
    expect(purchaseSql).toContain('"QualitySnapshot"');
    expect(purchaseSql).not.toContain("to_jsonb");
    expect(productSql).not.toContain('"updatedAt"');
    expect(purchaseSql).not.toContain('"updatedAt"');
  });

  it("preserves typed unavailable-history exceptions", () => {
    expect(dataExceptionReason.parse("history_expired")).toBe(
      "history_expired",
    );
  });
});

describe("dataQualityFilterPredicates", () => {
  it("accepts one-or-many values and routes related checks to the roll-up", () => {
    const table = storedEntryFor("purchase").table;
    expect(filterableChecks("purchase")).toContain("product_image");
    const predicates = dataQualityFilterPredicates("purchase", table, {
      dataStatus: ["needs_data"],
      dataGap: ["order_id", "product_image", "not_a_check"],
    });
    expect(predicates).toHaveLength(2);
    const gaps = render(predicates[1]!);
    expect(gaps).toContain('"QualitySnapshot"');
    expect(gaps).not.toContain('"Purchase"."orderId" IS NULL');
    expect(gaps).toContain('JOIN "Product" p');
    expect(gaps).not.toContain("not_a_check");
  });

  it("emits nothing for filters that name no data-quality field", () => {
    expect(
      dataQualityFilterPredicates("product", storedEntryFor("product").table, {
        nameFilter: "x",
      }),
    ).toEqual([]);
  });
});
