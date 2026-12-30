import { fromPartial } from "@total-typescript/shoehorn";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { setCfEnv } from "~/server/cf-env";

import {
  createInMemoryVectorizeIndex,
  productionVectorStore,
} from "./vector-store";

describe("production vector store", () => {
  afterEach(() => setCfEnv(undefined));

  it("deletes more ids than one Vectorize request accepts", async () => {
    const index = createInMemoryVectorizeIndex();
    setCfEnv(fromPartial<Env>({ VECTORIZE: index }));
    const ids = Array.from({ length: 261 }, (_, n) => `synthetic-${n}`);
    await productionVectorStore.upsert(
      ids.map((id) => ({ id, entityKind: "product", values: [1] })),
    );

    const deletes = vi.spyOn(index, "deleteByIds");
    await productionVectorStore.deleteByIds(ids);

    expect(index.vectors.size).toBe(0);
    expect(deletes.mock.calls.map(([batch]) => batch.length)).toEqual([
      100, 100, 61,
    ]);
    expect(deletes.mock.calls.flatMap(([batch]) => batch)).toEqual(ids);
  });
});
