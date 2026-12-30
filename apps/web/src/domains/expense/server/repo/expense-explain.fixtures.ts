import { z } from "zod";

const planNode = z.object({
  "Node Type": z.string(),
  "Relation Name": z.string().optional(),
  "Actual Loops": z.number().optional(),
  "Subplan Name": z.string().optional(),
  get Plans() {
    return z.array(planNode).optional();
  },
});

export const explainPlan = z.array(z.object({ Plan: planNode }));
export type ExplainPlan = z.infer<typeof explainPlan>;
const explainQueryRows = z.array(z.object({ "QUERY PLAN": explainPlan }));

export function visitExplainPlan(
  plans: ExplainPlan,
  inspect: (node: z.infer<typeof planNode>) => void,
) {
  const visit = (node: z.infer<typeof planNode>) => {
    inspect(node);
    node.Plans?.forEach(visit);
  };
  for (const { Plan } of plans) visit(Plan);
}

export function visitExplainRows(
  rows: unknown,
  inspect: (node: z.infer<typeof planNode>) => void,
) {
  for (const row of explainQueryRows.parse(rows))
    visitExplainPlan(row["QUERY PLAN"], inspect);
}
