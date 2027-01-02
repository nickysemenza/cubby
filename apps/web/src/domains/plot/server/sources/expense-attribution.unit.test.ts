import { ledgerPartyKind } from "@cubby/schemas/ledger-party";
import { sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vite-plus/test";

import {
  UNATTRIBUTED_BENEFICIARY_BUCKET,
  UNATTRIBUTED_FUNDER_BUCKET,
} from "../expense-drill";
import {
  expenseAllocationRelationWithAttribution,
  type PreparedExpenseAttribution,
} from "./expense";

const dialect = new PgDialect();

const normalizeSql = (query: string) => query.replace(/\s+/g, " ").trim();

const stubPrepared = () => ({
  allocations: sql`scoped_allocations_stub`,
  unscopedAllocations: sql`unscoped_allocations_stub`,
  scope: undefined,
});

const benWeightsStub = sql`SELECT 'exp-1'::uuid AS "expenseId", 'LPY-A' AS "partyKey", 'Member A' AS "partyLabel", ${ledgerPartyKind.enum.member}::text AS "partyKind", 1 AS weight`;
const funWeightsStub = sql`SELECT 'exp-1'::uuid AS "expenseId", 'LPY-B' AS "partyKey", 'Member B' AS "partyLabel", ${ledgerPartyKind.enum.member}::text AS "partyKind", 1 AS weight`;

describe("expenseAllocationRelationWithAttribution characterization", () => {
  it("returns prepared.allocations untouched when attribution is undefined", () => {
    const prepared = stubPrepared();
    expect(expenseAllocationRelationWithAttribution(prepared, undefined)).toBe(
      prepared.allocations,
    );
  });

  it("builds beneficiary-only Proportional Floor + Residual Interval Overlap CTEs with passthrough funder stage", () => {
    const attribution: PreparedExpenseAttribution = {
      needBeneficiary: true,
      needFunder: false,
      effectiveHouseholdSplit: false,
      beneficiaryWeightsSql: benWeightsStub,
    };

    const rendered = dialect.sqlToQuery(
      expenseAllocationRelationWithAttribution(stubPrepared(), attribution),
    );
    const text = normalizeSql(rendered.sql);

    expect(text).not.toContain("effective_members AS MATERIALIZED");
    expect(text).toContain("b_weights AS (");
    expect(text).toContain("b_exp_totals AS (");
    expect(text).toContain("b_party_seed AS (");
    expect(text).toContain("b_party_based AS (");
    expect(text).toContain("b_party_alloc AS (");
    expect(text).toContain("b_cells AS (");
    expect(text).toContain("b_row_deficits AS (");
    expect(text).toContain("b_col_deficits AS (");
    expect(text).toContain("after_b AS (");
    expect(text).toContain("ORDER BY b._p_rem DESC, b._party_key ASC");
    expect(text).toContain(
      "greatest(0::bigint, least(rd._r_end, cd._c_end) - greatest(rd._r_start, cd._c_start))",
    );
    expect(text).toContain("CASE WHEN c._exp_total < 0 THEN -1 ELSE 1 END");
    expect(text).not.toContain("f_weights AS (");
    expect(text).toContain('NULL::text AS "funderKey"');
    expect(text).toContain("FROM final_shares_raw fs");
    expect(text).toContain('fs."beneficiaryKind" IS DISTINCT FROM');
    expect(text).not.toContain('fs."funderKind" IS DISTINCT FROM');
    expect(rendered.params).toEqual([
      ledgerPartyKind.enum.member,
      UNATTRIBUTED_BENEFICIARY_BUCKET,
      ledgerPartyKind.enum.guest,
    ]);
  });

  it("builds funder-only CTEs with passthrough beneficiary stage", () => {
    const attribution: PreparedExpenseAttribution = {
      needBeneficiary: false,
      needFunder: true,
      effectiveHouseholdSplit: false,
      funderWeightsSql: funWeightsStub,
    };

    const rendered = dialect.sqlToQuery(
      expenseAllocationRelationWithAttribution(stubPrepared(), attribution),
    );
    const text = normalizeSql(rendered.sql);

    expect(text).not.toContain("b_weights AS (");
    expect(text).toContain('NULL::text AS "beneficiaryKey"');
    expect(text).toContain("f_weights AS (");
    expect(text).toContain("f_exp_totals AS (");
    expect(text).toContain("f_party_seed AS (");
    expect(text).toContain("f_party_based AS (");
    expect(text).toContain("f_party_alloc AS (");
    expect(text).toContain("f_cells AS (");
    expect(text).toContain("f_row_deficits AS (");
    expect(text).toContain("f_col_deficits AS (");
    expect(text).toContain("final_shares_raw AS (");
    expect(text).toContain(
      'ON rd."expenseId" = c."expenseId" AND rd._stage1_exp_idx = c._stage1_exp_idx',
    );
    expect(text).toContain(
      'ON cd."expenseId" = c."expenseId" AND cd."funderKey" = c."funderKey"',
    );
    expect(text).toContain('fs."funderKind" IS DISTINCT FROM');
    expect(text).not.toContain('fs."beneficiaryKind" IS DISTINCT FROM');
    expect(rendered.params).toEqual([
      ledgerPartyKind.enum.member,
      UNATTRIBUTED_FUNDER_BUCKET,
      ledgerPartyKind.enum.guest,
    ]);
  });

  it("chains beneficiary, funder, and both effective household redistribution stages with party filters", () => {
    const attribution: PreparedExpenseAttribution = {
      needBeneficiary: true,
      needFunder: true,
      effectiveHouseholdSplit: true,
      beneficiaryWeightsSql: benWeightsStub,
      funderWeightsSql: funWeightsStub,
      beneficiaries: ["LPY-A"],
      funders: ["LPY-B"],
    };

    const rendered = dialect.sqlToQuery(
      expenseAllocationRelationWithAttribution(stubPrepared(), attribution),
    );
    const text = normalizeSql(rendered.sql);

    expect(text).toContain("effective_members AS MATERIALIZED (");
    expect(text).toContain("b_weights AS (");
    expect(text).toContain("f_weights AS (");
    expect(text).toContain("eff_b_hh_rows AS (");
    expect(text).toContain("eff_b_hh_cells AS (");
    expect(text).toContain("eff_b_hh_row_def AS (");
    expect(text).toContain("eff_b_hh_col_def AS (");
    expect(text).toContain("eff_b_combined AS (");
    expect(text).toContain("final_shares_eff_b AS (");
    expect(text).toContain("eff_f_hh_rows AS (");
    expect(text).toContain("eff_f_hh_cells AS (");
    expect(text).toContain("eff_f_hh_row_def AS (");
    expect(text).toContain("eff_f_hh_col_def AS (");
    expect(text).toContain("eff_f_combined AS (");
    expect(text).toContain("final_shares_eff_f AS (");
    expect(text).toContain("FROM final_shares_eff_f fs");
    expect(text).toContain('c._member_key AS "beneficiaryKey"');
    expect(text).toContain('c._member_key AS "funderKey"');
    expect(text).toContain(
      'CASE WHEN bool_or("attributedCents" IS NULL) THEN NULL::bigint ELSE sum("attributedCents")::bigint END AS "attributedCents"',
    );
    expect(text).toContain('fs."beneficiaryKey" = ANY(');
    expect(text).toContain('fs."funderKey" = ANY(');
    expect(rendered.params).toContain(UNATTRIBUTED_BENEFICIARY_BUCKET);
    expect(rendered.params).toContain(UNATTRIBUTED_FUNDER_BUCKET);
    expect(rendered.params).toContain("household");
    expect(rendered.params).toContain("member");
    expect(rendered.params).toContain("guest");
  });
});
