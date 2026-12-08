import { MonitorIcon } from "@phosphor-icons/react/dist/csr/Monitor";
import { MoonIcon } from "@phosphor-icons/react/dist/csr/Moon";
import { SunIcon } from "@phosphor-icons/react/dist/csr/Sun";

import {
  type AppearanceSetting,
  useAppearanceSetting,
} from "~/lib/hooks/use-appearance";
import { Picker } from "~/ui/forms/picker";
import type { PickerOption } from "~/ui/forms/picker-option";

const APPEARANCE_OPTIONS: readonly (PickerOption & {
  value: AppearanceSetting;
})[] = [
  {
    value: "system",
    label: "System",
    icon: <MonitorIcon className="size-4" />,
  },
  { value: "light", label: "Light", icon: <SunIcon className="size-4" /> },
  { value: "dark", label: "Dark", icon: <MoonIcon className="size-4" /> },
];

export function AppearanceSettings() {
  const [setting, setSetting] = useAppearanceSetting();
  return (
    <Picker
      mode="segmented"
      label="Appearance"
      options={APPEARANCE_OPTIONS}
      value={setting}
      onValueChange={(value) => {
        const choice = APPEARANCE_OPTIONS.find(
          (option) => option.value === value,
        );
        if (choice) setSetting(choice.value);
      }}
    />
  );
}
