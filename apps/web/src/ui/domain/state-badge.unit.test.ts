import vectors from "@cubby/schemas/golden-vectors/record-state-role.json";
import { expect, it } from "vite-plus/test";
import { z } from "zod";

import { stateRole } from "./state-badge";

const cases = z
  .array(
    z.object({
      stage: z
        .enum(["needs_you", "stuck", "working", "waiting", "done", "ended"])
        .nullable(),
      phase: z.enum(["needs", "active", "finished"]),
      stalled: z.boolean(),
      wait: z.enum(["in_progress", "paused", "rate_limit", "retry"]).nullable(),
      role: z.string(),
    }),
  )
  .parse(vectors.cases);

it.each(cases)(
  "$phase phase, $stage stage, stalled $stalled, wait $wait -> $role",
  ({ stage, phase, stalled, wait, role }) => {
    expect(
      stateRole({
        phase,
        stage: stage ?? undefined,
        stalled,
        wait: wait ? { reason: wait } : undefined,
      }),
    ).toBe(role);
  },
);
