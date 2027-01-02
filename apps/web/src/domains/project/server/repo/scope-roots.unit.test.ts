import type { ProjectId } from "@cubby/schemas/identifiers";
import { fromAny } from "@total-typescript/shoehorn";
import { describe, expect, it } from "vite-plus/test";

import { findScopeRootIds } from "./dashboard-summary";

const pid = (n: number) =>
  fromAny<ProjectId, string>(
    `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
  );

describe("findScopeRootIds", () => {
  it("excludes in-scope descendants and keeps roots whose parent is out of scope", () => {
    const a = pid(1);
    const b = pid(2);
    const c = pid(3);
    const d = pid(4);
    const allRows = [
      { id: a, parentProjectId: null },
      { id: b, parentProjectId: a },
      { id: c, parentProjectId: b },
      { id: d, parentProjectId: null },
    ];

    expect([...findScopeRootIds([a, c, d], allRows)]).toEqual([a, d]);
    expect([...findScopeRootIds([b, c], allRows)]).toEqual([b]);
  });

  it("terminates safely when parent links form a cycle", () => {
    const a = pid(10);
    const b = pid(11);
    const c = pid(12);
    const allRows = [
      { id: a, parentProjectId: b },
      { id: b, parentProjectId: a },
      { id: c, parentProjectId: a },
    ];

    expect([...findScopeRootIds([a], allRows)]).toEqual([a]);
    expect([...findScopeRootIds([a, b], allRows)]).toEqual([]);
    expect([...findScopeRootIds([c], allRows)]).toEqual([c]);
  });
});
