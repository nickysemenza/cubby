import { getRouteApi } from "@tanstack/react-router";
import { useState } from "react";

import { GardenWorkbench } from "~/domains/garden/ui/garden-workbench";
import { Page } from "~/entity/page/page";
import { householdLocalDate } from "~/lib/household-date";

const route = getRouteApi("/_authenticated/garden/");

export function GardenWorkbenchPage() {
  const search = route.useSearch();
  const navigate = route.useNavigate();
  const [currentYear] = useState(() =>
    Number(householdLocalDate().slice(0, 4)),
  );
  const year = search.year ?? currentYear;
  const patchSearch = (patch: Partial<typeof search>) =>
    void navigate({ search: (previous) => ({ ...previous, ...patch }) });
  return (
    <Page
      variant="list"
      title="Garden workbench"
      layout="full"
      bodyGutter="standard"
    >
      <GardenWorkbench
        mode={search.mode ?? "plan"}
        year={year}
        crop={search.crop}
        location={search.location}
        onModeChange={(mode) => patchSearch({ mode })}
        onYearChange={(nextYear) => patchSearch({ year: nextYear })}
        onCropChange={(crop) => patchSearch({ crop })}
        onLocationChange={(location) => patchSearch({ location })}
      />
    </Page>
  );
}
