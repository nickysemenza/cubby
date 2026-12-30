import {
  connectedRecordsInputSchema,
  connectedRecordsOutputSchema,
  connectedRecordsPreviewInputSchema,
  connectedRecordsPreviewOutputSchema,
} from "@cubby/schemas/connected-records";
import {
  entityConnectionsInput,
  entityConnectionsOut,
  entityMergePreviewInput,
  entityMergePreviewOut,
} from "@cubby/schemas/entity-connections";
import {
  monthlyExpenseSpendInputSchema,
  monthlyExpenseSpendOutputSchema,
  detailActivityInputSchema,
  detailActivityOutputSchema,
} from "@cubby/schemas/entity-detail-data";
import {
  ENTITY_GRAPH_MAX_ROOTS,
  entityGraphExploreInputSchema,
  entityGraphExploreOutputSchema,
  entityGraphPathsInputSchema,
  entityGraphPathsOutputSchema,
  entityGraphInputSchema,
  entityGraphOutputSchema,
} from "@cubby/schemas/entity-graph";
import { recordTrace, traceInput } from "@cubby/schemas/observability";

import { ENTITY_ROOT_TAGS } from "~/contracts/cache-policy";
import { defineContract, query } from "~/contracts/define";
import {
  entityRecordsInputSchema,
  entityRecordsOutputSchema,
} from "~/contracts/entity-records.schema";
import {
  generatedEntityRelationListInputSchema,
  generatedEntityRelationListOutputSchema,
} from "~/entity/generated/entity-relation-lists.gen";

export const entityGraphContract = defineContract(
  "entity",
  {
    trace: query({
      exposure: "capability",
      readPolicy: "strong",
      input: traceInput,
      output: recordTrace,
      description:
        "Trace a record by shortcode through imports, source evidence, bookings, settlements and deliveries.",
    }),
    monthlyExpenseSpend: query({
      native: { method: "monthlyExpenseSpend" },
      input: monthlyExpenseSpendInputSchema,
      output: monthlyExpenseSpendOutputSchema,
      cache: { tags: [["relatedData"], ...ENTITY_ROOT_TAGS] },
    }),
    detailActivity: query({
      native: { method: "detailActivity" },
      input: detailActivityInputSchema,
      output: detailActivityOutputSchema,
      cache: { tags: [["relatedData"], ...ENTITY_ROOT_TAGS] },
    }),
    records: query({
      note: "Agents read relations through entity_graph_read.relation and entity_graph_read.connections",
      input: entityRecordsInputSchema,
      output: entityRecordsOutputSchema,
      cache: { tags: [["relatedData"], ...ENTITY_ROOT_TAGS] },
    }),
    connectedRecords: query({
      native: true,
      input: connectedRecordsInputSchema,
      output: connectedRecordsOutputSchema,
      cache: { tags: [["relatedData"], ...ENTITY_ROOT_TAGS] },
    }),
    connectedRecordsPreview: query({
      native: true,
      input: connectedRecordsPreviewInputSchema,
      output: connectedRecordsPreviewOutputSchema,
      cache: { tags: [["relatedData"], ...ENTITY_ROOT_TAGS] },
    }),
    explore: query({
      native: true,
      input: entityGraphExploreInputSchema,
      output: entityGraphExploreOutputSchema,
      cache: { tags: [["relatedData"], ...ENTITY_ROOT_TAGS] },
    }),
    graph: query({
      native: true,
      exposure: "capability",
      description: `Declared relations of up to ${ENTITY_GRAPH_MAX_ROOTS} records, one hop per relation: \`roots\` are \`{entity, id}\` shortcodes, \`relationshipKeys\` narrows to the relations the kind declares, and \`cursor\`/\`pageSize\` page each branch. A relation an entity declares needs no other tool.`,
      input: entityGraphInputSchema,
      output: entityGraphOutputSchema,
      cache: { tags: [["relatedData"], ...ENTITY_ROOT_TAGS] },
    }),
    graphPaths: query({
      input: entityGraphPathsInputSchema,
      output: entityGraphPathsOutputSchema,
      cache: { tags: [["relatedData"], ...ENTITY_ROOT_TAGS] },
    }),
    relation: query({
      native: true,
      nativeModels: { output: "json" },
      exposure: "capability",
      description:
        'A counted page of declared relation rows (optional `targetIds`). Purchase products and inverse product purchases union live Expense evidence with explicit links. Movement kinds describe actual Expenses and acquisition confirmations; hasPlanned marks future Expenses. Only explicit links can be unlinked. `purchase` `products`: the Products one Purchase names; `source` says why a row is there: "expense" when one of the order\'s own live Expenses names the product, "link" for an explicit purchaseProduct link (goods bought through allocation-basis installment Expenses, which never carry a productId), "both" when each exists. This is provenance, not money — no amount or quantity, nothing summed into spend; `linkAttachedAt` is null on an "expense" row, so only rows with it set have a link to unlink. `product` `components`: what one kit or multi-pack Product is made of, one row per distinct component with its quantity; each row\'s `price` is the component\'s effective price, which already blends its share of every kit it is in (weighted by the parts\' recorded Prices once each has one, by count until then) — do not add a kit share on top. `project` `resources`: the reusable tools and software explicitly used on one exact project; tools carry lifetime purchase/use economics, software the non-additive household spend charged during the project\'s window. Sub-project uses are separate.',
      input: generatedEntityRelationListInputSchema,
      output: generatedEntityRelationListOutputSchema,
      cache: { tags: [["relatedData"], ...ENTITY_ROOT_TAGS] },
    }),
    connections: query({
      native: true,
      exposure: "capability",
      description:
        'One-hop physical connections of any entity: what points at it (`incoming`) and what it points at (`outgoing`), grouped by edge with a count and the first linked records. A merged-away code is refused with the survivor\'s code. Pass `operation: "delete"` or `"merge"` to see each incoming group\'s declared disposition (block, detach, repoint, ...) before running it; advisory, since the mutation re-validates.',
      input: entityConnectionsInput,
      output: entityConnectionsOut,
      cache: { tags: [["relatedData"], ...ENTITY_ROOT_TAGS] },
    }),
    /** The suggested survivor and conflicting values before `entity.mutate` merge. */
    mergePreview: query({
      native: true,
      note: "Native and browser merge sheets; agents use entity_graph_read.connections and product merge_preview",
      input: entityMergePreviewInput,
      output: entityMergePreviewOut,
      cache: { tags: [["relatedData"], ...ENTITY_ROOT_TAGS] },
    }),
  },
  {
    exposure: "view",
    mcpToolGroup: "entity_graph_read",
    readPolicy: "financialEntity",
  },
);
