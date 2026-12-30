import type { Announcements, ScreenReaderInstructions } from "@dnd-kit/core";

interface DndAnnouncementLabels {
  item(activeId: string): string;
  target?(overId: string): string;
}

/** Build consistent, surface-specific live-region copy without sharing policy. */
export function createDndAnnouncements({
  item,
  target = (id) => id,
}: DndAnnouncementLabels): Announcements {
  return {
    onDragStart({ active }) {
      return `Picked up: ${item(String(active.id))}.`;
    },
    onDragOver({ active, over }) {
      if (!over)
        return `${item(String(active.id))} is not over a valid target.`;
      return `Move target: ${target(String(over.id))}.`;
    },
    onDragEnd({ active, over }) {
      if (!over) return `${item(String(active.id))} was not moved.`;
      return `Dropped: ${item(String(active.id))}, ${target(String(over.id))}.`;
    },
    onDragCancel({ active }) {
      return `Drag cancelled: ${item(String(active.id))}.`;
    },
  };
}

export const cubbyDndScreenReaderInstructions: ScreenReaderInstructions = {
  draggable:
    "Press space or enter to pick up. Use the arrow keys to move. Press space or enter to drop, or escape to cancel.",
};
