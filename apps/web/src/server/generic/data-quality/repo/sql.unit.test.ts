import {
  dataQualityScoreBand,
  dataQualityStatus,
  qualityScoreBand,
  relatedDataQualityEntities,
  scoredEntities,
} from "@cubby/schemas/data-quality";
import { type SQL } from "drizzle-orm";
import { alias, PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vite-plus/test";

import {
  expense,
  imageProcessingJob,
  product,
  purchase,
  run,
  spendingCategory,
} from "~/server/db/schema";

import { storedEntryFor } from "./entry";
import {
  checksOf,
  dataQualityFilterPredicates,
  dataQualitySortResolver,
  gapCondition,
  relatedGapCondition,
  gapCountSql,
  qualitySortKeySql,
  scoreBandCondition,
  scoreBandSql,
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
    [`scoreBandSql(${entity})`, () => scoreBandSql(entity)] as const,
    ...(["asc", "desc"] as const).map(
      (direction) =>
        [
          `qualitySortKeySql(${entity}, ${direction})`,
          () =>
            qualitySortKeySql(entity, storedEntryFor(entity).table, direction),
        ] as const,
    ),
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
    ["scoreBandSql", scoreBandSql],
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

  it("sorts by one key read from one snapshot lookup per direction", () => {
    const resolve = dataQualitySortResolver("product", product);
    const asc = resolve({ orderBy: "dataQuality", direction: "asc" })!;
    const desc = resolve({ orderBy: "dataQuality", direction: "desc" })!;
    expect(asc.map(render)).toEqual([
      `${render(qualitySortKeySql("product", product, "asc"))} asc NULLS LAST`,
    ]);
    expect(desc.map(render)).toEqual([
      `${render(qualitySortKeySql("product", product, "desc"))} desc NULLS LAST`,
    ]);
    for (const order of [...asc, ...desc])
      expect(render(order).match(/FROM "QualitySnapshot"/gu)).toHaveLength(1);
    // asc: defects first by score; desc: score first, a defect after its equal.
    expect(render(asc[0]!)).toMatch(/coalesce\(\(CASE[\s\S]*, 101\)/u);
    expect(render(asc[0]!)).toMatch(/ELSE 200 \+ \(CASE/u);
    expect(render(desc[0]!)).toMatch(/\* 2 \+ \(CASE WHEN s\.defects > 0/u);
    expect(resolve({ orderBy: "name", direction: "asc" })).toBeNull();
  });

  it("spells tiered completenessScore: null denominator, essential halving, 99 waiver/defect cap, 100 only when clean", () => {
    const rendered = render(scoreSql("product", product));
    expect(rendered).toContain('WHEN s."totalWeight" = 0 THEN NULL');
    expect(rendered).toContain(
      'WHEN s."essentialMissing" > 0 THEN least(99, round(50.0 * s."earnedWeight" / s."totalWeight"))::int',
    );
    expect(rendered).toContain(
      'WHEN s."earnedWeight" < s."totalWeight" THEN least(99, round(100.0 * s."earnedWeight" / s."totalWeight"))::int',
    );
    expect(rendered).toContain(
      'WHEN s."activeWaivers" > 0 OR s.defects > 0 THEN 99',
    );
    expect(rendered).toContain("ELSE 100 END");
    // Weights JSON map carries assessed tiers (3/2/1) and excludes defects (weight 0).
    const weightsJson = dialect
      .sqlToQuery(scoreSql("product", product))
      .params.find(
        (param): param is string =>
          typeof param === "string" && param.startsWith('{"'),
      );
    const weights = JSON.parse(weightsJson!) as Record<string, number>;
    expect(weights.product_category).toBe(3);
    expect(weights.product_brand).toBe(2);
    expect(weights.product_external_id).toBe(1);
    expect(weights.product_orphaned).toBeUndefined();
    expect(weights.product_name).toBeUndefined();

    // Entities with essential checks emit the essentialMissing halving branch.
    for (const [kind, table, essentialCheck] of [
      ["purchase", purchase, "purchase_itemization"],
      ["expense", expense, "expense_itemization"],
    ] as const) {
      const entitySql = render(scoreSql(kind, table));
      expect(entitySql).toContain(
        'WHEN s."essentialMissing" > 0 THEN least(99, round(50.0 * s."earnedWeight" / s."totalWeight"))::int',
      );
      const entityWeightsJson = dialect
        .sqlToQuery(scoreSql(kind, table))
        .params.find(
          (param): param is string =>
            typeof param === "string" && param.startsWith('{"'),
        );
      const entityWeights = JSON.parse(entityWeightsJson!) as Record<
        string,
        number
      >;
      expect(entityWeights[essentialCheck]).toBe(3);
    }

    // Problem-only system types score 100 when every applicable check passes and NULL otherwise.
    const catSql = render(scoreSql("spendingCategory", spendingCategory));
    expect(catSql).toContain(
      'WHEN s.defects = 0 AND s."activeWaivers" = 0 AND s."passedDefects" > 0 THEN 100',
    );
    expect(catSql).toContain("ELSE NULL END");
    expect(catSql).not.toContain("verifiedResult");

    // ImageJob uses the same problem-only SQL gate.
    const jobSql = render(scoreSql("imageJob", imageProcessingJob));
    expect(jobSql).toContain(
      'WHEN s.defects = 0 AND s."activeWaivers" = 0 AND s."passedDefects" > 0 THEN 100',
    );

    // Run additionally requires run_target_outcomes to pass (`verifiedResult > 0`).
    const runSql = render(scoreSql("run", run));
    expect(runSql).toContain(
      'WHEN s.defects = 0 AND s."activeWaivers" = 0 AND s."passedDefects" > 0 AND s."verifiedResult" > 0 THEN 100',
    );
    expect(dialect.sqlToQuery(scoreSql("run", run)).params).toContain(
      "run_target_outcomes",
    );
    const runStatusRendered = render(statusSql("run", run));
    expect(runStatusRendered).toContain("'complete'");
    expect(runStatusRendered).toContain("'not_assessed'");
    expect(dialect.sqlToQuery(statusSql("run", run)).params).toContain(
      "run_target_outcomes",
    );
  });
});

describe("aliased evaluation", () => {
  it("renders a related row's check against the alias, not the base table", () => {
    const related = alias(product, "dq_r");
    const rendered = render(gapCondition("product", "product_brand", related));
    expect(rendered).toContain('"dq_r"."id"');
    expect(rendered).toContain('"dq_r"."brandId"');
    expect(rendered).not.toContain('"Product"."brandId"');
  });

  it("rolls a related check up through the owner's link predicate", () => {
    const rendered = render(relatedGapCondition("purchase", "product_image"));
    expect(rendered).toContain('JOIN "Product" p');
    expect(rendered).toContain('line."purchaseId" = "Purchase"."id"');
  });
});

describe("dataQualityFilterPredicates", () => {
  it("accepts one-or-many values and routes related checks to the roll-up", () => {
    const table = storedEntryFor("purchase").table;
    const predicates = dataQualityFilterPredicates("purchase", table, {
      dataStatus: ["needs_data"],
      dataGap: ["order_id", "product_image", "not_a_check"],
    });
    expect(predicates).toHaveLength(2);
    const gaps = render(predicates[1]!);
    expect(gaps).toContain('"QualitySnapshot"');
    expect(gaps).not.toContain('"Purchase"."orderId" IS NULL');
    expect(gaps).toContain('JOIN "Product" p');
    const [, knownGaps] = dataQualityFilterPredicates("purchase", table, {
      dataStatus: ["needs_data"],
      dataGap: ["order_id", "product_image"],
    });
    expect(dialect.sqlToQuery(predicates[1]!)).toEqual(
      dialect.sqlToQuery(knownGaps!),
    );
  });

  it("routes score bands any-of and excludes keep unassessed rows", () => {
    const table = storedEntryFor("product").table;
    const [bands, excluded] = dataQualityFilterPredicates("product", table, {
      dataScoreBand: ["low", "partial"],
      dataScoreExclude: "defect",
    });
    // Two bands, one snapshot read: `band = ANY(...)`.
    expect(render(bands!).match(/FROM "QualitySnapshot"/gu)).toHaveLength(1);
    expect(render(bands!)).toMatch(/\) = ANY\(\$\d+::text\[\]\)\)$/u);
    expect(render(excluded!)).toMatch(/^NOT COALESCE\(/);
    const band = render(scoreBandSql("product"));
    expect(band).toMatch(/WHEN s\.defects > 0 THEN 'defect'/u);
    expect(band).toContain(">= 100 THEN 'complete'");
    expect(band).toContain(">= 60 THEN 'partial'");
    expect(band).toContain("ELSE 'low' END");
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
