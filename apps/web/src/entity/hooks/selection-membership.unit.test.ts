import { expect, it } from "vite-plus/test";

import { loadSelectionRecords } from "./selection-records";

it("rereads selected rows in the unresolved membership", async () => {
  const record = { id: "synthetic-unresolved" };
  const result = await loadSelectionRecords({
    ids: [record.id],
    filters: { project: "synthetic-project" },
    resultMembership: "unresolved",
    queryOptions: ({ filters, resultMembership: membership }) => {
      expect(filters).toEqual({
        project: "synthetic-project",
        ids: [record.id],
      });
      return {
        queryKey: ["selected", membership],
        execute: async () => ({
          items: membership === "unresolved" ? [record] : [],
          meta: { hasNextPage: false, pageIndex: 0, pageSize: 100 },
        }),
      };
    },
    signal: new AbortController().signal,
  });
  expect(result).toEqual([record]);
});
