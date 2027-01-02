import type { LedgerPartyShortcode } from "@cubby/schemas/identifiers";
import type { ProductExperienceOut } from "@cubby/schemas/ranking";
import { useMutation } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { toast } from "sonner";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { useMemberParties } from "~/entity/components/use-member-parties";
import { ranking } from "~/integrations/tanstack-query/generated/domains/ranking.gen";
import { formatPlainDate } from "~/lib/date-format";
import { MediaCover } from "~/ui/domain/media-cover";
import { RecordList, RecordRow } from "~/ui/domain/record-list";
import { AddIcon } from "~/ui/icons/add.gen";
import { DeleteIcon } from "~/ui/icons/delete.gen";
import { EditIcon } from "~/ui/icons/edit.gen";
import { HistoryIcon } from "~/ui/icons/history.gen";
import { RankingsIcon } from "~/ui/icons/rankings.gen";
import { RepairIcon } from "~/ui/icons/repair.gen";
import { UndoIcon } from "~/ui/icons/undo.gen";
import { Button } from "~/ui/primitives/button";
import { DropdownMenuItem } from "~/ui/primitives/dropdown-menu";
import { showErrorToast } from "~/ui/primitives/error-details";
import { LazyMoreMenu } from "~/ui/surfaces/more-menu-trigger";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import {
  ExperienceCorrectDialog,
  useMoveExperiences,
} from "./experience-correct-dialog";
import { ExperienceEditDialog } from "./experience-edit-dialog";
import { ExperienceNotes } from "./experience-note";
import { PhotoLayout } from "./experience-photo";
import {
  productRankings,
  useCanCompare,
  useRemoveExperience,
} from "./product-experience-queries";
import {
  experienceContext,
  experiencePhoto,
  formatScore,
  hasEntry,
  type ProductScope,
  productSummary,
  productTitle,
} from "./product-rating-format";

/** Opens Compare on this Product; absent until there are two to compare. */
export function CompareLink({
  scope,
  targetId,
  primary = false,
}: {
  scope: ProductScope;
  targetId: ProductExperienceOut["targetId"];
  primary?: boolean;
}) {
  if (!useCanCompare(scope, targetId)) return null;
  return (
    <Button
      variant={primary ? "default" : "outline"}
      size="sm"
      nativeButton={false}
      render={
        <Link
          to="/rankings"
          search={productRankings(scope, {
            pane: "compare",
            product: targetId,
          })}
        />
      }
    >
      <RankingsIcon aria-hidden />
      Compare this {scope.profile.labels.product.toLowerCase()}
    </Button>
  );
}

/** Adds the rest of the household, so the experience is theirs to note too. */
function ShareExperience({ experience }: { experience: ProductExperienceOut }) {
  const undo = useMutation(ranking.updateExperience.mutationOptions());
  const share = useMutation(ranking.updateExperience.mutationOptions());
  const missing = useMemberParties().filter(
    (party) =>
      !experience.participants.some(
        ({ ledgerPartyId }) => ledgerPartyId === party.id,
      ),
  );
  return missing.map((party) => (
    <Button
      key={party.id}
      type="button"
      variant="ghost"
      size="sm"
      disabled={share.isPending || undo.isPending}
      onClick={() =>
        share.mutate(
          {
            experienceId: experience.id,
            participants: [{ ledgerPartyId: party.id }],
          },
          {
            onSuccess: () => {
              toast.success(`${party.name} can add their own note`, {
                action: {
                  label: "Undo",
                  onClick: () => {
                    if (undo.isPending) return;
                    undo.mutate(
                      {
                        experienceId: experience.id,
                        removeParticipantIds: [party.id],
                      },
                      {
                        onError: (error) =>
                          showErrorToast(
                            error,
                            `Couldn't undo sharing with ${party.name}`,
                          ),
                      },
                    );
                  },
                },
              });
            },
          },
        )
      }
    >
      <AddIcon aria-hidden />
      Share with {party.name}
    </Button>
  ));
}

/**
 * One experience in full: its photo beside the Product, when and where, the
 * household's notes, and the signed-in member's own editor.
 */
export function ExperienceCard({
  experience,
  scope,
  me,
  onRemoved,
}: {
  experience: ProductExperienceOut;
  scope: ProductScope;
  me: LedgerPartyShortcode | null;
  onRemoved?: () => void;
}) {
  const [dialog, setDialog] = useState<"edit" | "correct" | null>(null);
  const remove = useRemoveExperience(scope, onRemoved);
  const moveBack = useMoveExperiences(scope);
  const { product, place, movedFrom } = experience;
  const { labels } = scope.profile;
  const title = productTitle(product, scope.profile);
  const summary = productSummary(product, scope.profile);
  const history = productRankings(scope, { product: product.id });
  return (
    <article aria-label={title}>
      <PhotoLayout
        url={experiencePhoto(experience)}
        title={title}
        heading={
          <Stack gap="sm" className="min-w-0">
            <Row align="center" gap="sm">
              <Row
                align="center"
                gap="sm"
                wrap
                className="min-w-0 text-xs text-muted-foreground"
              >
                {experience.date ? (
                  <time dateTime={experience.date}>
                    {formatPlainDate(experience.date)}
                  </time>
                ) : (
                  <span>No date</span>
                )}
                {place ? (
                  <EntityRefLink
                    entity="place"
                    id={place.id}
                    name={place.name}
                  />
                ) : null}
              </Row>
              <LazyMoreMenu
                aria-label={`More actions for ${title}`}
                className="ml-auto"
                contentClassName="w-56"
                disabled={remove.isPending || moveBack.isPending}
                items={() => (
                  <>
                    <DropdownMenuItem
                      render={<Link to="/rankings" search={history} />}
                    >
                      <HistoryIcon aria-hidden />
                      All {labels.experiences}
                    </DropdownMenuItem>
                    <DropdownMenuItem onClick={() => setDialog("edit")}>
                      <EditIcon aria-hidden />
                      Edit {labels.experience}
                    </DropdownMenuItem>
                    <DropdownMenuItem onClick={() => setDialog("correct")}>
                      <RepairIcon aria-hidden />
                      Correct {labels.product.toLowerCase()}
                    </DropdownMenuItem>
                    {movedFrom ? (
                      <DropdownMenuItem
                        onClick={() =>
                          moveBack.mutate({
                            experienceIds: [experience.id],
                            fromProductId: product.id,
                            target: { productId: movedFrom.id },
                          })
                        }
                      >
                        <UndoIcon aria-hidden />
                        Move back to {movedFrom.name}
                      </DropdownMenuItem>
                    ) : null}
                    <DropdownMenuItem
                      render={
                        <Link
                          to="/rankings"
                          search={{ ...history, create: true }}
                        />
                      }
                    >
                      <AddIcon aria-hidden />
                      Log another
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      variant="destructive"
                      onClick={() =>
                        remove.mutate({
                          experienceId: experience.id,
                          removed: true,
                        })
                      }
                    >
                      <DeleteIcon aria-hidden />
                      Remove {labels.experience}
                    </DropdownMenuItem>
                  </>
                )}
              />
            </Row>
            <h2 className="font-editorial text-xl/7 text-balance wrap-anywhere text-foreground-strong md:text-3xl/9">
              <Link
                to="/rankings"
                search={history}
                className="rounded-chip outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
              >
                {title}
              </Link>
            </h2>
            {summary ? (
              <p className="text-sm text-muted-foreground">{summary}</p>
            ) : null}
          </Stack>
        }
      >
        <Stack gap="md">
          <Row align="center" gap="sm" wrap className="empty:hidden">
            <CompareLink scope={scope} targetId={experience.targetId} />
            <ShareExperience experience={experience} />
          </Row>
          <ExperienceNotes
            key={experience.id}
            experience={experience}
            me={me}
          />
        </Stack>
      </PhotoLayout>
      {dialog === "edit" ? (
        <ExperienceEditDialog
          experience={experience}
          scope={scope}
          me={me}
          onClose={() => setDialog(null)}
        />
      ) : null}
      {dialog === "correct" ? (
        <ExperienceCorrectDialog
          experience={experience}
          scope={scope}
          onClose={() => setDialog(null)}
        />
      ) : null}
    </article>
  );
}

/** Compact history rows; each reopens its own experience. */
export function ExperienceList({
  experiences,
  scope,
  me,
  oneProduct = false,
  onOpen,
  "aria-label": label,
}: {
  experiences: readonly ProductExperienceOut[];
  scope: ProductScope;
  me: LedgerPartyShortcode | null;
  /** Rows under one Product lead with the day, since the page names it. */
  oneProduct?: boolean;
  onOpen: (experienceId: string) => void;
  "aria-label": string;
}) {
  return (
    <RecordList aria-label={label}>
      {experiences.map((experience) => {
        const { product, participants } = experience;
        const title = productTitle(product, scope.profile);
        const context = experienceContext(experience);
        const mine = participants.find(
          (participant) => participant.ledgerPartyId === me,
        );
        const quote =
          mine?.note ??
          participants.find((participant) => participant.note)?.note;
        const needsMine = me !== null && !hasEntry(mine);
        const url = experiencePhoto(experience);
        return (
          <RecordRow
            key={experience.id}
            leading={
              <MediaCover images={url ? [{ url }] : []} size={48} fit="cover" />
            }
            primary={
              <span className="font-medium wrap-anywhere">
                {oneProduct ? context : title}
              </span>
            }
            secondary={
              <>
                <span className="block">
                  {oneProduct ? product.size : context}
                </span>
                {quote ? (
                  <span className="line-clamp-2 text-foreground">{quote}</span>
                ) : null}
              </>
            }
            clip={false}
            facts={participants.flatMap((participant) =>
              participant.score === null
                ? []
                : [
                    {
                      id: participant.ledgerPartyId,
                      label:
                        participant.ledgerPartyId === me
                          ? "Mine"
                          : participant.name,
                      value: formatScore(participant.score),
                      className: "font-mono tabular-nums",
                    },
                  ],
            )}
            actions={
              <Button
                type="button"
                variant={needsMine ? "outline" : "ghost"}
                size="sm"
                aria-label={`${needsMine ? "Add my note" : "Open"}: ${title}, ${context}`}
                onClick={() => onOpen(experience.id)}
              >
                {needsMine ? "Add my note" : "Open"}
              </Button>
            }
          />
        );
      })}
    </RecordList>
  );
}
