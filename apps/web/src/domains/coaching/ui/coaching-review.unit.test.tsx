import {
  COACHING_ALGORITHM_VERSION,
  COACHING_DISCLAIMER,
  type CheckInProposalSnapshot,
  type CoachingCheckInPreviewOut,
  type CoachingProgramOut,
} from "@cubby/schemas/coaching";
import { testShortcode } from "@cubby/schemas/testing";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { coaching } from "~/integrations/tanstack-query/generated/domains/coaching.gen";
import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";

import { WeeklyCheckInSection } from "./coaching-review";

const MEMBER_ID = testShortcode("ledgerParty", "LPY-7777");
const FINGERPRINT = "a".repeat(64);

const program: CoachingProgramOut = {
  memberId: MEMBER_ID,
  effectiveFrom: "2026-04-01",
  effectiveTo: null,
  goalKind: "lose",
  targetWeightKg: 72,
  weeklyRatePct: 0.5,
  initialExpenditureKcal: 2450,
  calorieFloorKcal: 1400,
  proteinTargetMode: "g_per_kg",
  proteinTargetValue: 1.8,
  fatSharePct: 28,
  dayDistribution: {
    mode: "weekday_weekend",
    weekendShiftPct: 12,
    weekendDays: ["sat", "sun"],
  },
  checkInWeekday: 1,
  coachingMode: "adaptive",
  cutoverDate: "2026-04-05",
  sourcePrecedence: {
    intake: ["cubby_diary", "historical_import"],
    beforeCutoverIntake: ["historical_import", "cubby_diary"],
    weight: ["health_archive", "historical_import"],
  },
  activeTargetKcal: 2100,
  activeMacroTargets: {
    average: { kcal: 2100, proteinG: 135, carbsG: 230, fatG: 65 },
    byDay: {
      sun: { kcal: 2350, proteinG: 135, carbsG: 278, fatG: 73 },
      mon: { kcal: 2000, proteinG: 135, carbsG: 212, fatG: 62 },
      tue: { kcal: 2000, proteinG: 135, carbsG: 212, fatG: 62 },
      wed: { kcal: 2000, proteinG: 135, carbsG: 212, fatG: 62 },
      thu: { kcal: 2000, proteinG: 135, carbsG: 212, fatG: 62 },
      fri: { kcal: 2000, proteinG: 135, carbsG: 212, fatG: 62 },
      sat: { kcal: 2350, proteinG: 135, carbsG: 278, fatG: 73 },
    },
  },
  notes: null,
  updatedAt: new Date("2026-04-14T10:00:00.000Z"),
};

const proposal: CheckInProposalSnapshot = {
  algorithmVersion: COACHING_ALGORITHM_VERSION,
  checkInDate: "2026-04-13",
  windowFrom: "2026-04-07",
  windowTo: "2026-04-13",
  recommendation: "adjust",
  isHeld: false,
  holdReason: null,
  confidence: "high",
  previousTargetKcal: 2100,
  proposedTargetKcal: 2045,
  deltaKcal: -55,
  proposedMacroTargets: {
    average: { kcal: 2045, proteinG: 135, carbsG: 221, fatG: 64 },
    byDay: {
      sun: { kcal: 2290, proteinG: 135, carbsG: 268, fatG: 71 },
      mon: { kcal: 1945, proteinG: 135, carbsG: 202, fatG: 61 },
      tue: { kcal: 1945, proteinG: 135, carbsG: 202, fatG: 61 },
      wed: { kcal: 1945, proteinG: 135, carbsG: 202, fatG: 61 },
      thu: { kcal: 1945, proteinG: 135, carbsG: 202, fatG: 61 },
      fri: { kcal: 1945, proteinG: 135, carbsG: 202, fatG: 61 },
      sat: { kcal: 2290, proteinG: 135, carbsG: 268, fatG: 71 },
    },
  },
  trendWeightKg: 75.3,
  trendWeightStartKg: 75.6,
  weightVelocityKgPerWeek: -0.3,
  expenditureKcal: 2450,
  expenditureUncertaintyKcal: 105,
  validIntakeDays14: 13,
  fastingDays14: 0,
  partialOrUncertainDays14: 0,
  weighInDays14: 14,
  safetyAdjustments: [],
  uncertainDays: [],
  explanationSteps: [],
  disclaimer: COACHING_DISCLAIMER,
};

let restoreDispatch: (() => void) | undefined;

afterEach(() => {
  restoreDispatch?.();
  restoreDispatch = undefined;
});

describe("WeeklyCheckInSection concurrency guard", () => {
  it.each([
    { mode: "accept", button: "Accept target" },
    { mode: "skip", button: "Skip check-in" },
    { mode: "edit", button: "Save edited target" },
  ] as const)(
    "sends expectedPreviewFingerprint on $mode decisions",
    async ({ mode, button }) => {
      const harness = createBrowserTestHarness();
      const preview: CoachingCheckInPreviewOut = {
        memberId: MEMBER_ID,
        checkInDate: proposal.checkInDate,
        previewFingerprint: FINGERPRINT,
        existingDecision: null,
        liveProposal: proposal,
        recomputedDiffersFromDecision: false,
      };
      harness.queryClient.setQueryData(
        coaching.previewCheckIn.queryKey({
          memberId: MEMBER_ID,
          checkInDate: proposal.checkInDate,
        }),
        preview,
      );

      const calls: Array<{ operation: string; input: unknown }> = [];
      restoreDispatch = overrideOperationDispatch(async (operation, input) => {
        calls.push({ operation, input });
        if (operation === "coaching.decideCheckIn") {
          return {
            ok: true,
            data: {
              memberId: MEMBER_ID,
              checkInDate: proposal.checkInDate,
              windowFrom: proposal.windowFrom,
              windowTo: proposal.windowTo,
              algorithmVersion: proposal.algorithmVersion,
              status:
                mode === "accept"
                  ? "accepted"
                  : mode === "skip"
                    ? "skipped"
                    : "edited",
              proposal,
              acceptedTargetKcal: 2045,
              acceptedMacroTargets: proposal.proposedMacroTargets,
              editedReason: null,
              decidedAt: new Date("2026-04-14T10:05:00Z"),
            },
          };
        }
        return { ok: true, data: preview };
      });

      const onDecided = vi.fn();
      render(
        <WeeklyCheckInSection
          memberId={MEMBER_ID}
          isOwner
          program={program}
          pendingCheckIn={proposal}
          onDecided={onDecided}
        />,
        { wrapper: harness.wrapper },
      );

      if (mode === "skip") {
        fireEvent.click(screen.getByRole("button", { name: "Skip week" }));
      } else if (mode === "edit") {
        fireEvent.click(screen.getByRole("button", { name: "Edit target" }));
      }

      fireEvent.click(screen.getByRole("button", { name: button }));

      await waitFor(() => {
        expect(onDecided).toHaveBeenCalledTimes(1);
      });
      expect(calls).toContainEqual({
        operation: "coaching.decideCheckIn",
        input: expect.objectContaining({
          memberId: MEMBER_ID,
          checkInDate: proposal.checkInDate,
          decision: mode,
          expectedPreviewFingerprint: FINGERPRINT,
        }),
      });
      harness.dispose();
    },
  );

  it("keeps preview read-only without rendering Needs decision when pendingCheckIn is null", async () => {
    const harness = createBrowserTestHarness();
    const preview: CoachingCheckInPreviewOut = {
      memberId: MEMBER_ID,
      checkInDate: proposal.checkInDate,
      previewFingerprint: FINGERPRINT,
      existingDecision: null,
      liveProposal: proposal,
      recomputedDiffersFromDecision: false,
    };
    harness.queryClient.setQueryData(
      coaching.previewCheckIn.queryKey({ memberId: MEMBER_ID }),
      preview,
    );
    try {
      render(
        <WeeklyCheckInSection
          memberId={MEMBER_ID}
          isOwner
          program={program}
          pendingCheckIn={null}
          onDecided={vi.fn()}
        />,
        { wrapper: harness.wrapper },
      );

      expect(
        screen.queryByRole("button", { name: "Accept target" }),
      ).toBeNull();
      expect(screen.queryByRole("button", { name: "Skip week" })).toBeNull();
      expect(screen.queryByRole("button", { name: "Edit target" })).toBeNull();
    } finally {
      harness.dispose();
    }
  });
});
