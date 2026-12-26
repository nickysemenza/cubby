import { getRouteApi } from "@tanstack/react-router";
import { useState } from "react";

import { GardenWorkbench } from "~/domains/garden/ui/garden-workbench";
import { Page } from "~/entity/page/page";

const route = getRouteApi("/_authenticated/garden/");

export function GardenWorkbenchPage() {
  const search = route.useSearch();
  const navigate = route.useNavigate();
  const [currentYear] = useState(() => new Date().getUTCFullYear());
  const year = search.year ?? currentYear;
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
        onModeChange={(mode) =>
          void navigate({
            search: (previous) => ({ ...previous, mode }),
          })
        }
        onYearChange={(nextYear) =>
          void navigate({
            search: (previous) => ({ ...previous, year: nextYear }),
          })
        }
        onCropChange={(crop) =>
          void navigate({
            search: (previous) => ({ ...previous, crop }),
          })
        }
        onLocationChange={(location) =>
          void navigate({
            search: (previous) => ({ ...previous, location }),
          })
        }
      />
    </Page>
  );
}
