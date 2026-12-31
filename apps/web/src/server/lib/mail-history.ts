import {
  BROAD_MAIL_DEFERRED_REASON,
  emailStatus,
  mailboxClassification,
} from "@cubby/schemas/mailbox-research";

export const deferredHistoryStatuses = [
  emailStatus.enum.pending,
  emailStatus.enum.unsettled,
  emailStatus.enum.completed,
] as const;

export const isHistoryDeferredEmail = (
  mail: {
    deletedAt: Date | null;
    status: string;
    classification: string | null;
    classificationReason: string | null;
  } | null,
) =>
  Boolean(
    mail &&
    !mail.deletedAt &&
    deferredHistoryStatuses.some((status) => status === mail.status) &&
    mail.classification === mailboxClassification.enum.uncertain &&
    mail.classificationReason === BROAD_MAIL_DEFERRED_REASON,
  );
