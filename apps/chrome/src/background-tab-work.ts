/** The Cubby work that brought this specific Chrome document here. */
export type TabWork = {
  grantId: string;
  run: string;
  step: string;
  commandId?: string;
  target?: { label: string; shortcode: string };
  lastCarrierEventDay?: string | null;
};

export type DocumentTabWork = TabWork & {
  documentId: string;
  locationHash: string;
};

export const TAB_WORK_PREFIX = "tabWork:";
export const tabWorkKey = (tabId: number) => TAB_WORK_PREFIX + tabId;
