import { Link } from "@tanstack/react-router";

import { ProblemItemsAction } from "~/domains/work-queue/ui/problem-items-action";
import type { WorkActionProps } from "~/entity/work-queue/work-actions";
import { Button } from "~/ui/primitives/button";

import { UnitCoverageInlineFix } from "./unit-coverage-fix";

/** `productsWithIslandedMappings:add-conversion`: bridge the row's islands. */
export function IslandedMappingsAction(props: WorkActionProps<"item">) {
  return (
    <ProblemItemsAction
      {...props}
      problemKey="productsWithIslandedMappings"
      matches={(item, id) => item.id === id}
    >
      {(item, close) => (
        <UnitCoverageInlineFix
          item={{ kind: "islanded", ...item }}
          close={close}
        />
      )}
    </ProblemItemsAction>
  );
}

/** `ingredientsWithPartialCoverage:repair-coverage`: open the ingredient record
 * to inspect or add missing unit conversions. */
export function PartialCoverageAction(props: WorkActionProps<"item">) {
  return (
    <ProblemItemsAction
      {...props}
      problemKey="ingredientsWithPartialCoverage"
      matches={(item, id) => item.id === id}
    >
      {(item) => (
        <Button
          size="sm"
          variant="outline"
          nativeButton={false}
          render={
            <Link
              to="/ingredients/$shortcode"
              params={{ shortcode: item.ingredientId }}
            />
          }
        >
          Open {item.name}
        </Button>
      )}
    </ProblemItemsAction>
  );
}
