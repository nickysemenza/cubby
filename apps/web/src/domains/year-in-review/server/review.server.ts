import { userId } from "@cubby/schemas/identifiers";
import { rankingLeaderboardInput } from "@cubby/schemas/ranking";
import { runStatusLabel } from "@cubby/schemas/run-fields";

import { readDailyHealthQuantity } from "~/domains/health/server/repo/archive";
import { currentMemberLedgerParty } from "~/domains/ledger-party/server/repo/current-member-party";
import { aggregateSleepByWakeDate } from "~/domains/plot/sleep-aggregation";
import { rankingLeaderboard } from "~/domains/ranking/server/repo/ranking";
import { householdLocalDate, shiftPlainDate } from "~/lib/household-date";
import { db } from "~/server/db";
import { createAppError } from "~/server/errors/app-error";
import { readGuardSession } from "~/server/http/guard-session.boundary";

import {
  availableYears,
  type DateRange,
  inPeriod,
  type Review,
  type ReviewPeriod,
  reviewPeriods,
} from "../review";
import {
  healthTypes,
  readAttendance,
  readHousehold,
  readMoney,
  readRuns,
  readSleepSamples,
  recordedYears,
  type Viewer,
} from "./records.server";
import {
  summarizeAttendance,
  summarizeHealth,
  summarizeHousehold,
  summarizeMoney,
  summarizeRuns,
} from "./summarize";

async function buildPeriod(
  viewer: Viewer,
  range: DateRange,
): Promise<ReviewPeriod> {
  const priorDay = shiftPlainDate(range.from, -1);
  const attendance = await readAttendance(viewer, {
    from: priorDay,
    to: range.to,
  });
  const opening = summarizeAttendance(attendance, {
    from: priorDay,
    to: priorDay,
  });
  const scopedAttendance = {
    visits: attendance.visits.filter(
      (visit) =>
        (visit.attended && inPeriod(visit.start, range)) ||
        attendance.sets.some(
          ({ visit: id, day }) => id === visit.id && inPeriod(day, range),
        ),
    ),
    sets: attendance.sets.filter(({ day }) => inPeriod(day, range)),
  };
  const { shows, travel, attendedDates } = summarizeAttendance(
    scopedAttendance,
    range,
  );
  const readQuantity = async (type: string) =>
    (
      await readDailyHealthQuantity(
        viewer.db,
        viewer.party,
        type,
        range.from,
        range.to,
      )
    ).byDay;
  const steps = await readQuantity(healthTypes.walking);
  const exercise = await readQuantity(healthTypes.exercise);
  const energy = await readQuantity(healthTypes.energy);
  const sleepSamples = await readSleepSamples(viewer, range);
  const nights = aggregateSleepByWakeDate(sleepSamples, {
    dateFrom: range.from,
    dateTo: range.to,
  });
  const sleep = new Map(
    [...nights]
      .filter(([, night]) => night.asleepIntervals.length > 0)
      .map(([day, night]) => [day, night.totalAsleepHours]),
  );
  const {
    walking,
    sleep: sleepChapter,
    health,
  } = summarizeHealth(
    range,
    attendedDates,
    steps,
    sleep,
    exercise,
    energy,
    opening.attendedDates.has(priorDay),
  );
  const { spending, purchases, projectCosts } = summarizeMoney(
    await readMoney(viewer, range),
  );
  const { food, garden, projects } = summarizeHousehold(
    await readHousehold(viewer, range),
    projectCosts,
  );
  const automation = summarizeRuns(
    await readRuns(viewer, range),
    runStatusLabel,
  );
  return {
    shows,
    walking,
    sleep: sleepChapter,
    health,
    spending,
    purchases,
    food,
    garden,
    projects,
    travel,
    automation,
  };
}

export async function readYearInReview(
  headers: Headers,
  requestedYear?: number,
): Promise<Review> {
  const session = await readGuardSession(headers);
  if (!session)
    throw createAppError("UNAUTHORIZED", "Sign in to see your year in review.");
  const user = userId.parse(session.userId);
  const member = await currentMemberLedgerParty(db, { userId: user });
  if (!member)
    throw createAppError(
      "HOUSEHOLD_MEMBER_REQUIRED",
      "Connect your household member to see your year in review.",
    );
  const viewer = { db, user, party: member.id };
  const today = householdLocalDate();
  const { year, options } = availableYears(
    await recordedYears(viewer, today),
    today,
    requestedYear,
  );
  const periods = reviewPeriods(year, today);
  // Keep the two independent period reads within the Worker's DB socket budget.
  const reviews = await Promise.all([
    buildPeriod(viewer, periods[0]),
    buildPeriod(viewer, periods[1]),
  ]);
  if (reviews.some((period) => period.shows.measures[0]?.value)) {
    const ranking = await rankingLeaderboard(
      db,
      rankingLeaderboardInput.parse({
        scope: "outing_sets:shows",
        includeComedy: true,
        includeRecency: false,
      }),
      { actorLedgerPartyShortcode: member.shortcode, direct: true },
    );
    for (const [index, range] of periods.entries()) {
      reviews[index]!.shows.sections.push({
        label: "Personal show rankings",
        note: "Current rankings for attended sets from this period. Ranks are shown across your full show history.",
        rows: ranking.entries.flatMap(({ target, rank, comparisons }) =>
          target.entityRef &&
          target.date &&
          inPeriod(target.date, range) &&
          (comparisons > 0 || target.seedRating !== null)
            ? [
                {
                  key: `${target.date}/${target.label}/${rank}`,
                  label: target.label,
                  unit: "count" as const,
                  value: rank,
                  evidence: [
                    {
                      day: target.date,
                      label: target.entityName ?? target.label,
                      ref: { entity: "outing" as const, id: target.entityRef },
                    },
                  ],
                },
              ]
            : [],
        ),
      });
    }
  }
  return { year, options, periods, reviews };
}
