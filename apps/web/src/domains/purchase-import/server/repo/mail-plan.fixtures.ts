import { z } from "zod";

const planNodeSchema = z.object({
  "Node Type": z.string(),
  "Relation Name": z.string().optional(),
  "Index Name": z.string().optional(),
  Plans: z.array(z.unknown()).optional(),
});

export function collectPlanNodes(raw: unknown) {
  const nodes: Array<z.infer<typeof planNodeSchema>> = [];
  const visit = (value: unknown) => {
    const node = planNodeSchema.parse(value);
    nodes.push(node);
    node.Plans?.forEach(visit);
  };
  const top = z
    .array(z.object({ "QUERY PLAN": z.array(z.object({ Plan: z.unknown() })) }))
    .parse(raw);
  visit(top[0]!["QUERY PLAN"][0]!.Plan);
  return nodes;
}
