import { RUN_KINDS } from "@cubby/schemas/run-fields";

import { MaintenanceRunCard } from "~/domains/maintenance/ui/maintenance-run-card";
import { MaintenanceTools } from "~/domains/maintenance/ui/maintenance-tools";
import { DefinedRunSteps, WorkEffects } from "~/domains/run/ui/work-definition";
import { scheduleLabel } from "~/lib/household-schedule";
import { scheduledJobDescriptor } from "~/lib/schedule-descriptors";
import { Disclosure } from "~/ui/surfaces/disclosure";
import { Section } from "~/ui/surfaces/section";
import { Stack } from "~/ui/surfaces/stack";

export function MaintenanceSettings() {
  return (
    <Stack gap="lg">
      <Section
        headingAs="h3"
        title="Daily maintenance"
        caption={`${scheduleLabel(scheduledJobDescriptor("daily-maintenance"))}. Each run is logged.`}
      >
        <Stack gap="md">
          <WorkEffects explanation={RUN_KINDS.maintenance.explanation} />
          <Disclosure summary="The maintenance pass, step by step">
            <DefinedRunSteps kind={RUN_KINDS.maintenance} />
          </Disclosure>
          <MaintenanceRunCard />
        </Stack>
      </Section>
      <Section
        headingAs="h3"
        title="Repair tools"
        caption="Run targeted repairs and preview affected records first."
      >
        <MaintenanceTools />
      </Section>
    </Stack>
  );
}
