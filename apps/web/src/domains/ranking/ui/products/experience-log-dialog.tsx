import type {
  LedgerPartyShortcode,
  ProductShortcode,
} from "@cubby/schemas/identifiers";
import { getErrorMessage } from "@cubby/schemas/values/error-utils";
import { useInfiniteQuery, useMutation } from "@tanstack/react-query";
import { useEffect, useId, useRef, useState } from "react";

import { ai } from "~/integrations/tanstack-query/generated/domains/ai.gen";
import { ranking } from "~/integrations/tanstack-query/generated/domains/ranking.gen";
import { householdLocalDate } from "~/lib/household-date";
import { MediaCover } from "~/ui/domain/media-cover";
import { UndoIcon } from "~/ui/icons/undo.gen";
import { Alert, AlertDescription, AlertTitle } from "~/ui/primitives/alert";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import { LoadingLine } from "~/ui/primitives/loading-line";
import { Overlay } from "~/ui/surfaces/overlay";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import { CompareLink } from "./experience-card";
import { ExperienceCorrectDialog } from "./experience-correct-dialog";
import { type Occasion, OccasionFields } from "./experience-edit-dialog";
import {
  EMPTY_NOTE,
  type NoteDraft,
  noteEntry,
  NoteFields,
} from "./experience-note";
import {
  type ExperiencePhoto,
  ExperiencePhotoField,
  useExperiencePhoto,
} from "./experience-photo";
import {
  experiencePages,
  useRemoveExperience,
} from "./product-experience-queries";
import {
  experienceContext,
  experiencePhoto,
  type ProductScope,
  productSummary,
  productTitle,
  sentenceCase,
} from "./product-rating-format";
import {
  CandidateList,
  knownTarget,
  type ProductTarget,
  ProductTargetFields,
  useProductTarget,
} from "./product-target";

/** The same occasion belongs on the entry that already exists; only another one starts anew. */
function SameOccasionNotice({
  productId,
  scope: {
    profile: { labels },
  },
  onReopen,
}: {
  productId: ProductShortcode;
  scope: ProductScope;
  onReopen: (experienceId: string) => void;
}) {
  const history = useInfiniteQuery(experiencePages({ productId }));
  const latest = history.data?.pages
    .flatMap((page) => page.items)
    .find((item) => item.product.id === productId);
  const { fetchNextPage, hasNextPage, isFetching, isError } = history;
  useEffect(() => {
    if (!latest && hasNextPage && !isFetching && !isError) void fetchNextPage();
  }, [latest, hasNextPage, isFetching, isError, fetchNextPage]);
  if (!latest) return null;
  return (
    <Alert variant="info">
      <AlertTitle>Same {labels.experience}?</AlertTitle>
      <AlertDescription>
        <p>
          Last logged {experienceContext(latest)}. Reopen it to add your note,
          or carry on to log another.
        </p>
        <Button
          type="button"
          className="mt-2"
          variant="outline"
          size="sm"
          onClick={() => onReopen(latest.id)}
        >
          Reopen that {labels.experience}
        </Button>
      </AlertDescription>
    </Alert>
  );
}

/**
 * Log one occasion. A name is enough; a photo fills in only what it supports.
 * Nothing here touches purchases or stock.
 */
export function ExperienceLogDialog({
  scope,
  me,
  productId,
  onReopen,
  onClose,
}: {
  scope: ProductScope;
  me: LedgerPartyShortcode | null;
  /** Log this Product again. */
  productId?: ProductShortcode;
  onReopen: (experienceId: string) => void;
  onClose: () => void;
}) {
  const formId = useId();
  const { profile } = scope;
  const { labels } = profile;
  // One key per occasion: a retry after a lost response returns what it saved.
  const [idempotencyKey] = useState(() => crypto.randomUUID());
  const target = useProductTarget({ scope, initialId: productId });
  const [occasion, setOccasion] = useState<Occasion>(() => ({
    date: householdLocalDate(),
    place: null,
    // The signed-in member tried it until someone changes the list.
    members: me ? [me] : [],
  }));
  const [note, setNote] = useState<NoteDraft>(EMPTY_NOTE);
  const [correcting, setCorrecting] = useState(false);
  const iTried = me !== null && occasion.members.includes(me);

  const identify = useMutation({
    ...ai.identifyProduct.mutationOptions(),
    // Failing to read a photo never blocks typing the name.
    onError: () => undefined,
  });
  // Only the photo on screen may fill the form, and never after a Product is chosen.
  const readingId = useRef<string | null>(null);
  const chosenIdRef = useRef(target.chosenId);
  chosenIdRef.current = target.chosenId;
  const readPhoto = ({ id, url }: ExperiencePhoto) => {
    readingId.current = id;
    identify.mutate(
      { imageUrls: [url], categoryId: scope.categoryId },
      {
        onSuccess: (read) => {
          if (readingId.current === id && !chosenIdRef.current)
            target.applyPhoto(read);
        },
      },
    );
  };
  const photo = useExperiencePhoto(null, {
    // A Product already chosen needs nothing from its photo.
    onUploaded: (uploaded) => {
      if (!chosenIdRef.current) readPhoto(uploaded);
    },
    onDiscarded: () => {
      readingId.current = null;
      identify.reset();
    },
  });
  const reading =
    photo.value !== null && !target.chosenId && identify.isPending;

  const log = useMutation({
    ...ranking.logExperience.mutationOptions(),
    // The dialog shows its own failure.
    onError: () => undefined,
  });
  const undo = useRemoveExperience(scope, onClose);

  const submit = (to: ProductTarget) =>
    log.mutate({
      target: to,
      idempotencyKey,
      date: occasion.date,
      placeId: occasion.place?.id ?? null,
      imageId: photo.value?.id ?? null,
      participants: occasion.members.map((ledgerPartyId) =>
        ledgerPartyId === me
          ? { ledgerPartyId, ...noteEntry(note) }
          : { ledgerPartyId },
      ),
    });

  const close = (open: boolean) => {
    if (!open) onClose();
  };
  const error = log.error ? getErrorMessage(log.error) : undefined;

  const saved =
    log.data?.status === "saved" ? log.data.experiences[0] : undefined;
  if (saved) {
    const url = experiencePhoto(saved);
    const summary = productSummary(saved.product, profile);
    return (
      <Overlay
        open
        onOpenChange={close}
        size="md"
        title={`${sentenceCase(labels.experience)} saved`}
        pending={undo.isPending}
        footer={
          <Row justify="between" gap="sm">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={undo.isPending}
              onClick={() =>
                undo.mutate({ experienceId: saved.id, removed: true })
              }
            >
              <UndoIcon aria-hidden />
              Undo
            </Button>
            <Button type="button" size="sm" onClick={onClose}>
              Done
            </Button>
          </Row>
        }
      >
        <Stack gap="md">
          <Row align="center" gap="md">
            <MediaCover images={url ? [{ url }] : []} size={88} fit="cover" />
            <div className="min-w-0 flex-1">
              <p className="font-editorial text-xl/7 wrap-anywhere text-foreground-strong">
                {productTitle(saved.product, profile)}
              </p>
              {summary ? <Description size="xs">{summary}</Description> : null}
              <Description size="xs">{experienceContext(saved)}</Description>
            </div>
          </Row>
          <Row gap="sm" wrap>
            <CompareLink scope={scope} targetId={saved.targetId} primary />
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => setCorrecting(true)}
            >
              Not right? Correct it
            </Button>
          </Row>
        </Stack>
        {correcting ? (
          <ExperienceCorrectDialog
            experience={saved}
            scope={scope}
            onClose={() => setCorrecting(false)}
            // What this sheet shows is now wrong; the page behind it reads
            // the corrected one.
            onCorrected={onClose}
          />
        ) : null}
      </Overlay>
    );
  }

  if (log.data?.status === "choose")
    return (
      <Overlay
        open
        onOpenChange={close}
        size="md"
        title={`Which ${labels.product.toLowerCase()} is this?`}
        description="More than one could match, so nothing is saved yet."
        footer={
          <Row justify="between" gap="sm">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => log.reset()}
            >
              Back
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => submit(target.target(true))}
            >
              None of these, add new
            </Button>
          </Row>
        }
      >
        <CandidateList
          candidates={log.data.candidates}
          profile={profile}
          onPick={({ id }) => {
            // Kept, so a failed save goes back to the form with this choice.
            target.choose(id);
            submit(knownTarget(scope, id));
          }}
        />
      </Overlay>
    );

  return (
    <Overlay
      open
      onOpenChange={close}
      size="md"
      title={labels.log}
      error={error}
      primary={{
        label: labels.log,
        form: formId,
        pending: log.isPending,
        // A name typed by hand never waits on the photo.
        disabled:
          photo.isUploading || occasion.members.length === 0 || !target.ready,
      }}
    >
      <form
        id={formId}
        onSubmit={(event) => {
          event.preventDefault();
          // New place opens its own form inside this one's tree.
          if (event.target !== event.currentTarget) return;
          submit(target.target(false));
        }}
      >
        <Stack gap="lg">
          <Stack gap="md">
            <ExperiencePhotoField
              photo={photo}
              description="Fills in what the photo shows."
              disabled={log.isPending}
            />
            {reading ? <LoadingLine label="Reading the photo…" /> : null}
            {photo.value && !target.chosenId && identify.isError ? (
              <output className="block text-xs text-muted-foreground">
                The photo couldn’t be read. It’s kept; type the name below.
              </output>
            ) : null}
            <ProductTargetFields
              target={target}
              disabled={log.isPending}
              onDescribe={() => {
                if (photo.value) readPhoto(photo.value);
              }}
            />
            {target.chosenId ? (
              <SameOccasionNotice
                productId={target.chosenId}
                scope={scope}
                onReopen={onReopen}
              />
            ) : null}
          </Stack>
          <OccasionFields
            value={occasion}
            onChange={setOccasion}
            me={me}
            disabled={log.isPending}
          />
          {iTried ? (
            <NoteFields
              value={note}
              onChange={setNote}
              disabled={log.isPending}
            />
          ) : null}
        </Stack>
      </form>
    </Overlay>
  );
}
