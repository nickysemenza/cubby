import { ledgerPartyShortcode } from "@cubby/schemas/identifiers";
import { WORKED_BY_LABELS, type WorkedBy } from "@cubby/schemas/project-report";
import type { SyncActivityDay } from "@cubby/schemas/sync-activity";
import { useState } from "react";

import {
  instantFigure,
  type SyncJob,
  SourceSyncCard,
  SyncDayStrip,
} from "~/domains/account/ui/source-sync-card";
import { AuthEntryFrame } from "~/domains/auth/ui/auth-entry-frame";
import { Prose } from "~/domains/docs/ui/components/prose";
import {
  HouseholdTag,
  MemberCell,
  type MemberTarget,
  type MemberView,
  MemberViewToggle,
} from "~/domains/ledger-party/ui/member-scope";
import { LegalPage } from "~/domains/legal/ui/legal-page";
import { PendingButton } from "~/domains/maintenance/ui/pending-button";
import { WorkedByLabel } from "~/domains/project/ui/report/report-parts";
import { ScheduleCounts } from "~/domains/schedule/ui/schedule-counts";
import { BrandLink } from "~/domains/shell/ui/brand-link";
import { SubtaskProgress } from "~/domains/task/ui/subtask-progress";
import { Button } from "~/ui/primitives/button";

import { useFixture } from "./sandbox-context";
import { Demo } from "./specimen-kit";

function interceptLinks(event: React.MouseEvent) {
  if (event.target instanceof Element && event.target.closest("a")) {
    event.preventDefault();
  }
}

const SAMPLE_NOW = Date.parse("2026-12-17T19:00:00.000Z");

const SAMPLE_DAYS: readonly SyncActivityDay[] = [
  4, 6, 0, 9, 12, 7, 3, 8, 11, 5, 9, 14, 6, 2,
].map((count, index) => ({
  day: `2026-12-${String(4 + index).padStart(2, "0")}`,
  count,
}));

function BackgroundSyncSpecimen() {
  const f = useFixture();
  const jobs: SyncJob[] = [
    {
      name: "New orders",
      state: { label: "Running", stage: "working" },
      moved: instantFigure("2026-12-17T18:52:00.000Z", SAMPLE_NOW),
      progress: { value: "12 of 40", detail: "pages" },
      pace: { value: "18/min" },
      limits: { value: "3 of 30", detail: "reads left today" },
      about: f.sentence,
      history: (
        <SyncDayStrip caption="Orders read" days={SAMPLE_DAYS} unit="orders" />
      ),
    },
    {
      name: "Older orders",
      state: { label: "Stalled", stage: "stuck", stalled: true },
      moved: instantFigure("2026-12-15T02:00:00.000Z", SAMPLE_NOW),
      progress: { value: "3 of 120", tone: "warning" },
    },
    {
      name: "Sign-in",
      state: {
        label: "Needs you",
        stage: "needs_you",
        reason: "Sign in again to continue.",
      },
      moved: instantFigure(null, SAMPLE_NOW),
      limits: {
        value: "Blocked",
        detail: "provider refused",
        tone: "destructive",
      },
    },
  ];
  return (
    <div className="grid min-w-0 gap-4" onClickCapture={interceptLinks}>
      <Demo label="SourceSyncCard (running, stalled, needs you)" stack>
        <SourceSyncCard
          name="Sample shop"
          jobs={jobs}
          actions={
            <Button size="sm" variant="outline">
              Sync now
            </Button>
          }
          sourcesLinkLabel="See in Sources"
        />
      </Demo>
      <Demo label="SyncDayStrip alone (hidden until two days)" stack>
        <SyncDayStrip caption="Messages" days={SAMPLE_DAYS} unit="messages" />
        <SyncDayStrip
          caption="One day only"
          days={SAMPLE_DAYS.slice(0, 1)}
          unit="messages"
        />
      </Demo>
    </div>
  );
}

function PublicPagesSpecimen() {
  const f = useFixture();
  return (
    <div className="grid min-w-0 gap-4" onClickCapture={interceptLinks}>
      <Demo label="BrandLink">
        <BrandLink />
      </Demo>
      <Demo label="AuthEntryFrame" stack>
        <div className="overflow-hidden rounded-sheet border border-border [&>section]:min-h-72">
          <AuthEntryFrame>
            <div className="space-y-3 rounded-sheet border border-border bg-sheet p-4">
              <h3 className="text-base font-semibold text-foreground-strong">
                Sign in to Cubby
              </h3>
              <p className="text-sm text-muted-foreground">{f.sentence}</p>
              <Button>Continue</Button>
            </div>
          </AuthEntryFrame>
        </div>
      </Demo>
      <Demo label="LegalPage" stack>
        <div className="max-h-72 overflow-auto rounded-sheet border border-border">
          <LegalPage title="Sample policy" updated="December 1, 2026">
            <p>{f.sentence}</p>
            <h2 className="text-lg font-semibold">What we keep</h2>
            <p>
              Nothing here names a real household. See the{" "}
              <a href="#privacy">privacy note</a>.
            </p>
          </LegalPage>
        </div>
      </Demo>
      <Demo label="Prose" stack>
        <Prose>
          <h2>Restocking</h2>
          <p>
            {f.sentence} Read the <a href="#guide">guide</a> or run{" "}
            <code>pnpm check</code>.
          </p>
          <ul>
            <li>Count the shelf.</li>
            <li>
              <strong>Order</strong> what is missing.
            </li>
          </ul>
          <pre>
            <code>{f.url}</code>
          </pre>
        </Prose>
      </Demo>
    </div>
  );
}

const MEMBER_A = ledgerPartyShortcode.parse("LPY-2D9F");
const MEMBER_UNKNOWN = ledgerPartyShortcode.parse("LPY-7H3K");

function MemberScopeSpecimen() {
  const f = useFixture();
  const [view, setView] = useState<MemberView>("mine");
  const members: readonly MemberTarget[] = [
    {
      shortcode: MEMBER_A,
      name: f.personName,
      email: f.email,
      userId: null,
      image: null,
      isSelf: true,
    },
  ];
  return (
    <div className="grid min-w-0 gap-4">
      <Demo label="MemberViewToggle">
        <MemberViewToggle view={view} onChange={setView} />
      </Demo>
      <Demo label="MemberCell (known, unknown) and HouseholdTag">
        <span className="text-sm">
          <MemberCell ledgerPartyId={MEMBER_A} members={members} />
        </span>
        <span className="text-sm">
          <MemberCell ledgerPartyId={MEMBER_UNKNOWN} members={members} />
        </span>
        <HouseholdTag />
      </Demo>
    </div>
  );
}

const WORKED_BY = Object.keys(WORKED_BY_LABELS) as WorkedBy[];

function WorkMarksSpecimen() {
  return (
    <div className="grid min-w-0 gap-4">
      <Demo label="SubtaskProgress (nothing when there are no subtasks)">
        <SubtaskProgress done={2} total={5} />
        <SubtaskProgress done={5} total={5} />
        <SubtaskProgress done={0} total={0} />
      </Demo>
      <Demo label="ScheduleCounts">
        <ScheduleCounts
          label="Sample schedule counts"
          items={[
            { value: 4, one: "task", many: "tasks" },
            { value: 1, one: "planting", many: "plantings" },
            { value: 0, many: "overdue" },
          ]}
        />
      </Demo>
      <Demo label="WorkedByLabel" className="gap-x-4">
        {WORKED_BY.map((value) => (
          <span key={value} className="text-sm">
            <WorkedByLabel value={value} />
          </span>
        ))}
      </Demo>
      <Demo label="PendingButton (idle, pending, disabled)">
        <PendingButton
          onClick={() => {}}
          isPending={false}
          idleLabel="Run check"
          pendingLabel="Checking…"
        />
        <PendingButton
          onClick={() => {}}
          isPending
          idleLabel="Run check"
          pendingLabel="Checking…"
        />
        <PendingButton
          onClick={() => {}}
          disabled
          isPending={false}
          idleLabel="Run check"
          pendingLabel="Checking…"
        />
      </Demo>
    </div>
  );
}

export const accountSiteSpecimens = {
  "background-sync": BackgroundSyncSpecimen,
  "public-pages": PublicPagesSpecimen,
  "member-scope": MemberScopeSpecimen,
  "work-marks": WorkMarksSpecimen,
};
