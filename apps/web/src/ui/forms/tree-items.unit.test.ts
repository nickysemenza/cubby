import { describe, expect, it } from "vite-plus/test";

import { treePickerItems } from "./tree-items";

interface Node {
  id: string;
  parentId: string | null;
  name: string;
  groupOnly?: boolean;
}

describe("treePickerItems", () => {
  const nodes: Node[] = [
    { id: "root", parentId: null, name: "Home", groupOnly: true },
    { id: "child", parentId: "root", name: "Utilities" },
  ];

  it("keeps nodes in the tree and applies disabledReasonOf when defined", () => {
    const items = treePickerItems(nodes, {
      idOf: (node) => node.id,
      parentIdOf: (node) => node.parentId,
      labelOf: (node) => node.name,
      disabledReasonOf: (node) => (node.groupOnly ? "Group only" : undefined),
    });

    expect(items).toHaveLength(2);
    expect(items[0]?.id).toBe("root");
    expect(items[0]?.presentation?.disabledReason).toBe("Group only");
    expect(items[0]?.presentation?.depth).toBe(0);
    expect(items[1]?.id).toBe("child");
    expect(items[1]?.presentation?.depth).toBe(1);
    expect(items[1]?.presentation?.disabledReason).toBeUndefined();
    expect("disabledReason" in (items[1]?.presentation ?? {})).toBe(false);
  });

  it("omits disabledReason when disabledReasonOf is not provided", () => {
    const items = treePickerItems(nodes, {
      idOf: (node) => node.id,
      parentIdOf: (node) => node.parentId,
      labelOf: (node) => node.name,
    });

    expect(items[0]?.presentation?.disabledReason).toBeUndefined();
    expect("disabledReason" in (items[0]?.presentation ?? {})).toBe(false);
  });
});
