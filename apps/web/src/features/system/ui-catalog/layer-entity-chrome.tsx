import { EntityCover } from "~/entity/components/entity-cover";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { CurrencyValue } from "~/ui/data-ink/currency-value";
import { StateBadge } from "~/ui/domain/state-badge";
import { Button } from "~/ui/primitives/button";
import { PageHeader } from "~/ui/surfaces/page-header";

import { SAMPLE_IMAGE_URL, useFixture } from "./sandbox-context";
import { Demo, type SpecimenRenderers } from "./specimen-kit";

function EntityRefLinkSpecimen() {
  const f = useFixture();
  return (
    <div
      className="grid gap-3"
      onClickCapture={(event) => {
        if (event.target instanceof Element && event.target.closest("a")) {
          event.preventDefault();
        }
      }}
    >
      <Demo label="Pills by entity">
        <EntityRefLink
          entity="product"
          id={f.productCode}
          name={f.productName}
        />
        <EntityRefLink
          entity="recipe"
          id={f.recipeCode}
          name="Weeknight lentil soup"
        />
        <EntityRefLink entity="vendor" id={f.vendorCode} name={f.vendorName} />
      </Demo>
      <Demo label="Parent, qualifier, emoji and bare">
        <EntityRefLink
          entity="location"
          id="LOC-3H8N"
          name="Shelf B"
          parent="Kitchen"
        />
        <EntityRefLink
          entity="product"
          id={f.productCode}
          name={f.productShort}
          qualifier="3 L tin"
        />
        <EntityRefLink
          entity="project"
          id="PRJ-2K8D"
          name="Spring garden"
          emoji="🌱"
        />
        <EntityRefLink bare entity="task" id="TSK-4M7Q" name="Order seeds" />
      </Demo>
      <Demo label="With a cover image">
        <EntityRefLink
          entity="product"
          id={f.productCode}
          name={f.productShort}
          displayImage={{ url: SAMPLE_IMAGE_URL }}
        />
      </Demo>
    </div>
  );
}

function EntityCoverSpecimen() {
  const f = useFixture();
  return (
    <Demo label="Photo and per-entity fallbacks">
      <EntityCover
        entity="product"
        images={[{ url: SAMPLE_IMAGE_URL }]}
        alt={f.productShort}
        size={64}
      />
      {(["product", "recipe", "vendor", "location", "plant"] as const).map(
        (entity) => (
          <EntityCover key={entity} entity={entity} images={[]} size={48} />
        ),
      )}
    </Demo>
  );
}

function PageHeaderChromeSpecimen() {
  const f = useFixture();
  return (
    <div className="rounded-sheet border border-border bg-sheet p-4">
      <PageHeader
        layout="stacked"
        breadcrumb={
          <span className="inline-flex flex-wrap items-center gap-1.5 text-sm">
            <EntityRefLink
              bare
              entity="location"
              id="LOC-3H8N"
              name="Kitchen"
            />
            <span aria-hidden className="text-muted-foreground">
              /
            </span>
            <span className="text-muted-foreground">Products</span>
          </span>
        }
        media={
          <EntityCover
            entity="product"
            images={[{ url: SAMPLE_IMAGE_URL }]}
            alt={f.productShort}
            size={56}
          />
        }
        title={f.productName}
        status={
          <StateBadge
            option={{ label: "Needs you", stage: "needs_you" }}
            phase="needs"
          />
        }
        facts={[
          <span key="qty">
            <strong>{f.count}</strong> on hand
          </span>,
          <span key="price">
            <CurrencyValue value={f.amount} interactive={false} /> last paid
          </span>,
          <span key="vendor" className="inline-flex items-center gap-1">
            from{" "}
            <EntityRefLink
              entity="vendor"
              id={f.vendorCode}
              name={f.vendorName}
            />
          </span>,
        ]}
        actions={
          <>
            <Button variant="outline">Edit</Button>
            <Button>Restock</Button>
          </>
        }
      />
    </div>
  );
}

export const entityChromeSpecimens: SpecimenRenderers<"entity-chrome"> = {
  "entity-ref-link": EntityRefLinkSpecimen,
  "entity-cover": EntityCoverSpecimen,
  "page-header-chrome": PageHeaderChromeSpecimen,
};
