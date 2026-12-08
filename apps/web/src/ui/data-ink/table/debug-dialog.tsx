import { useState, type ReactElement } from "react";

import { DialogTrigger } from "~/ui/primitives/dialog";
import JsonRenderer from "~/ui/primitives/json-renderer";
import { Overlay } from "~/ui/surfaces/overlay";
import { Panel } from "~/ui/surfaces/panel";

interface DebugDialogProps {
  data: unknown;
  trigger: ReactElement;
  title?: string;
}

export function DebugDialog({
  data,
  trigger,
  title = "Debug Data",
}: DebugDialogProps) {
  const [open, setOpen] = useState(false);
  return (
    <Overlay
      open={open}
      onOpenChange={setOpen}
      title={title}
      size="full"
      trigger={<DialogTrigger render={trigger} />}
    >
      <Panel tone="muted" className="overflow-auto">
        <JsonRenderer input={data} pretty />
      </Panel>
    </Overlay>
  );
}
