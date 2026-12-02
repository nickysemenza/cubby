import { RUN_KINDS } from "@cubby/schemas/run-fields";

import { MaintenanceRunCard } from "~/features/maintenance/maintenance-run-card";
import { MaintenanceTools } from "~/features/maintenance/maintenance-tools";
import { DefinedRunSteps, WorkEffects } from "~/features/run/work-definition";
import { Disclosure } from "~/ui/layout/disclosure";
import { Section } from "~/ui/layout/section";
import { Stack } from "~/ui/layout/stack";

/**
 * Operator controls, open like every band: the run status reads once the card
 * scrolls into view and repair counts only for the tool in use, so opening
 * Settings stays cheap. The pass's step list keeps its step disclosure.
 */
export function MaintenanceSettings() {
  return (
    <Stack gap="lg">
      <Section
        headingAs="h3"
        title="Daily maintenance"
        caption="Daily at 7 a.m. America/Los_Angeles, following daylight saving time. Each step is recorded in a Run."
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
        caption="Occasional repairs. Each command owns its scope and effects; previews inspect current candidates."
      >
        <MaintenanceTools />
      </Section>
    </Stack>
  );
}
