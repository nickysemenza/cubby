import {
  fieldValueOf,
  type ComputedFieldEnvelopeValue,
} from "@cubby/schemas/field-envelope";
import type {
  FinancialTransactionPurchaserBasis,
  FinancialTransactionPurchaserCertainty,
} from "@cubby/schemas/financial-transaction-fields";
import type { LedgerPartyShortcode } from "@cubby/schemas/identifiers";
import type { ReactElement } from "react";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { MemberAvatar } from "~/entity/components/member-avatar";
import {
  firstNameOf,
  useMemberIdentity,
} from "~/entity/components/member-full-name";
import { Badge } from "~/ui/primitives/badge";
import { NoneValue } from "~/ui/primitives/none-value";
import { LazyTooltip } from "~/ui/primitives/tooltip";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

export function readLikelyPurchaserFields(fields: {
  likelyPurchaserId?: ComputedFieldEnvelopeValue<LedgerPartyShortcode>;
  likelyPurchaserCertainty?: ComputedFieldEnvelopeValue<FinancialTransactionPurchaserCertainty>;
  likelyPurchaserBasis?: ComputedFieldEnvelopeValue<FinancialTransactionPurchaserBasis>;
  likelyPurchaserLabel?: ComputedFieldEnvelopeValue<string>;
}) {
  return {
    partyId: fields.likelyPurchaserId
      ? fieldValueOf(fields.likelyPurchaserId)
      : null,
    certainty: fields.likelyPurchaserCertainty
      ? fieldValueOf(fields.likelyPurchaserCertainty)
      : null,
    basis: fields.likelyPurchaserBasis
      ? fieldValueOf(fields.likelyPurchaserBasis)
      : null,
    label: fields.likelyPurchaserLabel
      ? fieldValueOf(fields.likelyPurchaserLabel)
      : null,
  };
}

function basisTooltip(
  basis: FinancialTransactionPurchaserBasis | null | undefined,
  label: string | null | undefined,
): string | undefined {
  if (label && label.trim().length > 0) return label;
  if (!basis || basis.source === "none") return undefined;
  if (basis.source === "mixed_history" && basis.splits.length > 0) {
    const splits = basis.splits
      .map((split) => `${split.partyName} ${split.count}`)
      .join(", ");
    return `Unknown: mixed order history (${splits}).`;
  }
  return undefined;
}

function withOptionalTooltip(
  explanation: string | undefined,
  node: ReactElement,
) {
  return explanation ? (
    <LazyTooltip content={explanation}>{node}</LazyTooltip>
  ) : (
    node
  );
}

function CompactLikelyPurchaser({
  partyId,
  partyName,
  certainty,
  explanation,
}: {
  partyId: LedgerPartyShortcode;
  partyName: string;
  certainty: FinancialTransactionPurchaserCertainty | null;
  explanation: string | undefined;
}) {
  const shortName = firstNameOf(partyName);
  if (certainty === "likely") {
    return withOptionalTooltip(
      explanation,
      <span
        data-likely-purchaser="likely"
        className="inline-flex max-w-full min-w-0 items-center gap-1 rounded-chip border border-dashed border-proposal-border bg-proposal-surface px-1.5 py-0.5 text-xs text-foreground"
      >
        <MemberAvatar ledgerPartyId={partyId} name={partyName} size="compact" />
        <span className="truncate">{shortName}</span>
        <span className="shrink-0 text-2xs font-medium text-primary">
          Likely
        </span>
      </span>,
    );
  }

  return withOptionalTooltip(
    explanation,
    <span
      data-likely-purchaser="confirmed"
      className="inline-flex max-w-full min-w-0 items-center gap-1.5 text-xs text-foreground"
    >
      <MemberAvatar ledgerPartyId={partyId} name={partyName} size="compact" />
      <span className="truncate">{shortName}</span>
    </span>,
  );
}

export function LikelyPurchaser({
  partyId,
  certainty,
  basis,
  label,
  compact = false,
}: {
  partyId: LedgerPartyShortcode | null;
  certainty: FinancialTransactionPurchaserCertainty | null;
  basis: FinancialTransactionPurchaserBasis | null | undefined;
  label?: string | null;
  compact?: boolean;
}) {
  const explanation = basisTooltip(basis, label);
  const memberIdentity = useMemberIdentity({
    ledgerPartyId: partyId,
    name: basis?.partyName,
  });
  const partyName = basis?.partyName?.trim() || memberIdentity.name;

  if (partyId === null) {
    if (!compact) {
      return explanation ? (
        <span className="text-xs text-muted-foreground">{explanation}</span>
      ) : null;
    }
    return withOptionalTooltip(
      explanation,
      <span className="inline-flex items-center">
        <NoneValue />
      </span>,
    );
  }

  if (compact) {
    return (
      <CompactLikelyPurchaser
        partyId={partyId}
        partyName={partyName}
        certainty={certainty}
        explanation={explanation}
      />
    );
  }

  return (
    <Stack gap="tight" className="min-w-0">
      <Row gap="sm" align="center" className="min-w-0">
        <EntityRefLink
          entity="ledgerParty"
          id={partyId}
          name={basis?.partyName ?? undefined}
        />
        {certainty === "likely" && (
          <Badge
            variant="outline"
            size="xs"
            className="border-dashed border-proposal-border bg-proposal-surface text-primary"
          >
            Likely
          </Badge>
        )}
      </Row>
      {explanation && (
        <span className="text-2xs text-muted-foreground">{explanation}</span>
      )}
    </Stack>
  );
}
