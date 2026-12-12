import {
  dataQualityScoreBand,
  dataQualityStatus,
  qualityScoreBand,
  relatedDataQualityEntities,
  scoredEntities,
} from "@cubby/schemas/data-quality";
import { getTableName, type SQL } from "drizzle-orm";
import { alias, PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vite-plus/test";

import { product } from "~/server/db/schema";

import { storedEntryFor } from "./entry";
import {
  checksOf,
  dataQualityFilterPredicates,
  dataQualitySortResolver,
  filterableChecks,
  defectRankSql,
  gapCondition,
  relatedGapCondition,
  gapCountSql,
  scoreBandCondition,
  scoreSql,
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
    [`scoreSql(${entity})`, () => scoreSql(entity)] as const,
    [`defectRankSql(${entity})`, () => defectRankSql(entity)] as const,
    ...dataQualityScoreBand.options.map(
      (band) =>
        [
          `scoreBandCondition(${entity}, ${band})`,
          () => scoreBandCondition(entity, band),
        ] as const,
    ),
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

/**
 * Lists read published states and the reason for a published waiver. They
 * must never evaluate live evidence or use unrelated source tables.
 */
describe("gaps and status use published quality and waiver reasons", () => {
  it.each([
    ["gapCountSql", gapCountSql],
    ["statusSql", statusSql],
    ["scoreSql", scoreSql],
    ["defectRankSql", defectRankSql],
    [
      "statusCondition",
      (entity: "vendor") => statusCondition(entity, "complete"),
    ],
  ] as const)("%s", (_, build) => {
    const sources = [...render(build("vendor")).matchAll(/FROM "(\w+)"/gu)].map(
      ([, table]) => table,
    );
    expect(new Set(sources)).toEqual(
      new Set(["QualitySnapshot", "DataException"]),
    );
    expect(render(build("vendor"))).toContain('w."entityId" = dq."entityId"');
  });

  it("sorts asc by defect rank, then the numeric score; desc by score first", () => {
    const resolve = dataQualitySortResolver("product", product);
    const asc = resolve({ orderBy: "dataQuality", direction: "asc" })!;
    const desc = resolve({ orderBy: "dataQuality", direction: "desc" })!;
    expect(asc.map(render)).toEqual([
      `${render(defectRankSql("product", product))} asc`,
      `${render(scoreSql("product", product))} asc NULLS LAST`,
    ]);
    expect(desc.map(render)).toEqual([
      `${render(scoreSql("product", product))} desc NULLS LAST`,
      `${render(defectRankSql("product", product))} desc`,
    ]);
    expect(resolve({ orderBy: "name", direction: "asc" })).toBeNull();
  });

  it("spells completenessScore: null denominator, 100 only when closed, capped at 99", () => {
    const rendered = render(scoreSql("product", product));
    expect(rendered).toMatch(/WHEN s\.passed \+ s\.missing = 0 THEN NULL/);
    expect(rendered).toMatch(/WHEN s\.missing = 0 THEN 100/);
    expect(rendered).toContain(
      "least(99, round(100.0 * s.passed / (s.passed + s.missing)))::int",
    );
    // Diagnostics never count toward the score's denominator, but an open
    // diagnostic defect still ranks the record as a defect.
    const arrays = dialect
      .sqlToQuery(scoreSql("product", product))
      .params.filter(
        (param): param is string =>
          typeof param === "string" && param.startsWith("{"),
      );
    const [assessed, , defects] = arrays;
    expect(assessed).toContain("product_name");
    expect(assessed).not.toContain("product_orphaned");
    expect(defects).toContain("product_orphaned");
  });

  it("sorts unassessed records after every assessed record", () => {
    for (const direction of ["asc", "desc"]) {
      const orders = dataQualitySortResolver(
        "product",
        product,
      )({
        orderBy: "dataQuality",
        direction,
      })!;
      const score = orders.find((order) =>
        render(order).startsWith(render(scoreSql("product", product))),
      );
      expect(render(score!)).toMatch(/ NULLS LAST$/);
    }
  });
});

describe("aliased evaluation", () => {
  it("renders a related row's check against the alias, not the base table", () => {
    const related = alias(product, "dq_r");
    const rendered = render(gapCondition("product", "product_brand", related));
    expect(rendered).toContain('"dq_r"."id"');
    expect(rendered).toContain('"dq_r"."brandId"');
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
    const purchaseSql = render(gapCondition("purchase", "paperwork_mismatch"));
    expect(purchaseSql).toContain('"QualitySnapshot"');
    expect(purchaseSql).not.toContain("to_jsonb");
    expect(purchaseSql).not.toContain('"updatedAt"');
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

  it("routes score bands any-of and excludes keep unassessed rows", () => {
    const table = storedEntryFor("product").table;
    const [bands, excluded] = dataQualityFilterPredicates("product", table, {
      dataScoreBand: ["low", "partial"],
      dataScoreExclude: "defect",
    });
    expect(render(bands!)).toContain(" OR ");
    expect(render(bands!)).toMatch(/>= 0 AND .* < 60/s);
    expect(render(bands!)).toMatch(/>= 60 AND .* < 100/s);
    expect(render(excluded!)).toMatch(/^NOT COALESCE\(/);
    expect(render(scoreBandCondition("product", "complete"))).toMatch(
      /= 1 AND .* >= 100\)$/s,
    );
    expect(render(scoreBandCondition("product", "defect"))).toMatch(/= 0\)$/);
  });

  it("bands records the way the SQL predicate does", () => {
    expect(qualityScoreBand("defect", 100)).toBe("defect");
    expect(qualityScoreBand("needs_data", 50)).toBe("low");
    expect(qualityScoreBand("needs_data", 59)).toBe("low");
    expect(qualityScoreBand("needs_data", 60)).toBe("partial");
    expect(qualityScoreBand("needs_data", 99)).toBe("partial");
    expect(qualityScoreBand("complete", 100)).toBe("complete");
    expect(qualityScoreBand("not_assessed", null)).toBeNull();
  });

  it("emits nothing for filters that name no data-quality field", () => {
    expect(
      dataQualityFilterPredicates("product", storedEntryFor("product").table, {
        nameFilter: "x",
      }),
    ).toEqual([]);
  });
});
