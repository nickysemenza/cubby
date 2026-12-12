import { entityRefKey } from "@cubby/schemas/entity";
import type { ImageUrlSummary } from "@cubby/schemas/image-summary";
import { describe, expect, it } from "vite-plus/test";

import { mergeMemberAvatarFallbacks } from "./entity-media";

describe("mergeMemberAvatarFallbacks", () => {
  it("fills missing ledgerParty covers from user avatars without overwriting canonical covers", () => {
    const canonicalKey = entityRefKey("ledgerParty", "MEM-1111");
    const avatarOnlyKey = entityRefKey("ledgerParty", "MEM-2222");
    const invalidKey = entityRefKey("ledgerParty", "MEM-3333");

    const covers = new Map<string, ImageUrlSummary>([
      [
        canonicalKey,
        { url: "https://media.example.invalid/canonical-cover.jpg" },
      ],
    ]);

    const merged = mergeMemberAvatarFallbacks(covers, [
      {
        code: "MEM-1111",
        url: "https://media.example.invalid/user-avatar-1.jpg",
      },
      {
        code: "MEM-2222",
        url: "https://media.example.invalid/user-avatar-2.jpg",
      },
      {
        code: "MEM-3333",
        url: null,
      },
    ]);

    expect(merged.get(canonicalKey)).toEqual({
      url: "https://media.example.invalid/canonical-cover.jpg",
    });
    expect(merged.get(avatarOnlyKey)).toEqual({
      url: "https://media.example.invalid/user-avatar-2.jpg",
    });
    expect(merged.has(invalidKey)).toBe(false);
  });
});
