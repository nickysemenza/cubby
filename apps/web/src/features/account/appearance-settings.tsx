import {
  type AppearanceSetting,
  useAppearanceSetting,
} from "~/lib/hooks/use-appearance";
import { Picker } from "~/ui/forms/picker";
import type { PickerOption } from "~/ui/forms/picker-option";
import { DarkThemeIcon } from "~/ui/icons/dark-theme.gen";
import { LightThemeIcon } from "~/ui/icons/light-theme.gen";
import { SystemThemeIcon } from "~/ui/icons/system-theme.gen";

const APPEARANCE_OPTIONS: readonly (PickerOption & {
  value: AppearanceSetting;
})[] = [
  {
    value: "system",
    label: "System",
    icon: <SystemThemeIcon className="size-4" />,
  },
  {
    value: "light",
    label: "Light",
    icon: <LightThemeIcon className="size-4" />,
  },
  { value: "dark", label: "Dark", icon: <DarkThemeIcon className="size-4" /> },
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
