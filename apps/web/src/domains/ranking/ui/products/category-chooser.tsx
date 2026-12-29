import { productCategoryShortcode } from "@cubby/schemas/identifiers";
import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { useState } from "react";

import { EntityEditDialog } from "~/entity/editing/entity-edit-dialog";
import { Picker } from "~/entity/picker/picker";
import { referenceEntitySearch } from "~/entity/picker/reference-entity-search";
import { ranking } from "~/integrations/tanstack-query/generated/domains/ranking.gen";
import { formatCount } from "~/lib/number-format";
import { RecordList, RecordRow } from "~/ui/domain/record-list";
import { FormFieldGroup } from "~/ui/forms/form-field-group";
import { Button } from "~/ui/primitives/button";
import { QueryError } from "~/ui/primitives/error-display";
import { ListLoadingSkeleton } from "~/ui/primitives/loading-skeletons";
import { Section } from "~/ui/surfaces/section";
import { Stack } from "~/ui/surfaces/stack";

import { PickerBoundary } from "./picker-boundary";
import { productRankings } from "./product-experience-queries";

const WithCategorySearch = referenceEntitySearch("productCategory");

/** Which category to rate: one in use, any other, or a new one with a ready setup. */
export function CategoryChooser() {
  const navigate = useNavigate();
  const query = useQuery(ranking.scopes.queryOptions({}));
  const [creating, setCreating] = useState<
    NonNullable<typeof query.data>["profiles"][number] | null
  >(null);
  const open = (id: string) =>
    void navigate({
      to: "/rankings",
      search: productRankings({
        categoryId: productCategoryShortcode.parse(id),
      }),
    });
  if (query.isPending)
    return <ListLoadingSkeleton count={3} label="Loading categories…" />;
  if (query.isError)
    return <QueryError query={query} title="rated categories" />;
  const { scopes, profiles } = query.data;
  const unused = profiles.filter(
    ({ key }) => !scopes.some((scope) => scope.profileKey === key),
  );
  return (
    <Stack gap="lg">
      {scopes.length > 0 ? (
        <Section headingAs="h2" title="Rated categories">
          <RecordList aria-label="Rated categories">
            {scopes.map((scope) => (
              <RecordRow
                key={scope.categoryId}
                primary={
                  <Link
                    to="/rankings"
                    search={productRankings(scope)}
                    className="min-w-0 font-medium wrap-anywhere outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    {scope.emoji ? (
                      <span aria-hidden className="mr-1.5">
                        {scope.emoji}
                      </span>
                    ) : null}
                    {scope.name}
                  </Link>
                }
                trailing={`${formatCount(scope.experienceCount)} ${
                  scope.experienceCount === 1
                    ? scope.profile.labels.experience
                    : scope.profile.labels.experiences
                }`}
              />
            ))}
          </RecordList>
        </Section>
      ) : null}
      <FormFieldGroup
        label={
          scopes.length > 0
            ? "Rate another category"
            : "Choose a category to rate"
        }
        description="Any product category works. Each one keeps its own rankings."
      >
        {({ controlId, describedBy }) => (
          <PickerBoundary controlId={controlId}>
            <WithCategorySearch>
              {({ items, onCreateNew: _onCreateNew, ...search }) => (
                <Picker
                  {...search}
                  entity="productCategory"
                  inputId={controlId}
                  aria-describedby={describedBy}
                  label="Category"
                  placeholder="Search categories"
                  items={items}
                  value={null}
                  setValue={(item) => {
                    if (item) open(item.id);
                  }}
                />
              )}
            </WithCategorySearch>
          </PickerBoundary>
        )}
      </FormFieldGroup>
      {unused.length > 0 ? (
        <Section
          headingAs="h2"
          title="Ready-made setups"
          caption="Creates a category with its own fields and wording. Already have one? Choose it above, then pick its setup."
        >
          <RecordList aria-label="Ready-made setups">
            {unused.map((setup) => (
              <RecordRow
                key={setup.key}
                primary={
                  <span className="font-medium">
                    {setup.profile.labels.product}
                  </span>
                }
                secondary={[
                  setup.profile.labels.brand,
                  ...setup.profile.fields.map((field) => field.label),
                ].join(", ")}
                actions={
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    aria-label={`Create ${setup.profile.labels.product} category`}
                    onClick={() => setCreating(setup)}
                  >
                    Create category
                  </Button>
                }
              />
            ))}
          </RecordList>
        </Section>
      ) : null}
      {creating ? (
        <EntityEditDialog
          open
          onOpenChange={(next) => {
            if (!next) setCreating(null);
          }}
          // The full form: quick capture has no setup field and would drop it.
          request={{
            entity: "productCategory",
            operation: "create",
            intent: "full",
            seed: {
              name: creating.profile.labels.product,
              ratingProfile: creating.key,
            },
          }}
          onSuccess={(result) => open(result.id)}
        />
      ) : null}
    </Stack>
  );
}
