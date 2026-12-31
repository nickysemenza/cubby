import vectors from "@cubby/schemas/golden-vectors/person-avatar-tone.json";
import { describe, expect, it } from "vite-plus/test";
import { z } from "zod";

import { avatarToneIndex, personInitials } from "./person-avatar";

const schema = z.object({
  toneCount: z.number().int().positive(),
  tones: z.array(
    z.object({
      id: z.string(),
      toneIndex: z.number().int().min(0),
    }),
  ),
  initials: z.array(
    z.object({
      name: z.string(),
      initials: z.string(),
    }),
  ),
});

const parsed = schema.parse(vectors);

describe("person-avatar golden vectors", () => {
  it.each(parsed.tones)("toneIndex($id) -> $toneIndex", ({ id, toneIndex }) => {
    expect(avatarToneIndex(id)).toBe(toneIndex);
    expect(toneIndex).toBeLessThan(parsed.toneCount);
  });

  it.each(parsed.initials)(
    "personInitials($name) -> $initials",
    ({ name, initials }) => {
      expect(personInitials(name)).toBe(initials);
    },
  );
});
