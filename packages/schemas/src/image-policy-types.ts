import type { Entity } from "./entity";
import type { PhotoCategoryKey } from "./photo-categories";

type ImageStorage = false | "gallery" | "cover" | "logo";

export type ImageIngressBinding =
  | {
      readonly field: string;
      readonly from: "source-id" | "source-id-list" | "capture-date";
    }
  | {
      readonly field: string;
      readonly from: "source-field";
      readonly sourceField: string;
    }
  | {
      readonly field: string;
      readonly from: "constant";
      readonly value: string | number | boolean | null;
    }
  | {
      readonly field: string;
      readonly from: "relation-items";
      readonly item: {
        readonly field: string;
        readonly from: "source-id" | "source-field" | "constant";
        readonly sourceField?: string;
        readonly value?: string | number | boolean | null;
      };
    };

type ImageRoutePredicate = {
  readonly field: string;
  readonly oneOf: readonly string[];
};

export type ImageIngressRoute = {
  readonly routeId: string;
  readonly sourceEntity: Entity;
  readonly targetEntity: Entity;
  readonly kind: "self" | "existingRelated" | "createRelated" | "createSelf";
  readonly storage: ImageStorage;
  readonly relationPath: readonly string[];
  readonly bindings: readonly ImageIngressBinding[];
  readonly append: boolean;
  readonly requiresReplaceConfirmation: boolean;
  readonly choice: "primary" | "alternate" | "prompt";
  readonly primaryWhen: ImageRoutePredicate | null;
  readonly enabled: boolean;
  readonly disabledReason: string | null;
};

import type { BorrowedImageDisplaySourceClass } from "./image-summary";
export {
  imageDisplaySourceClassValues,
  type BorrowedImageDisplaySourceClass,
  type ImageDisplaySourceClass,
} from "./image-summary";

export type ImageDisplayBinding = {
  readonly ruleId: string;
  readonly relationPath: readonly string[];
  readonly targetEntity: Entity;
  readonly priority: number;
  readonly sourceClass: BorrowedImageDisplaySourceClass;
  readonly ordering: "declared" | "newest" | "oldest";
  readonly orderByField: string | null;
  readonly galleryEligible: boolean;
  readonly identityEvidence: false;
};

type ImageVisualEvidenceBinding = {
  readonly relationPath: readonly string[];
  readonly targetEntity: Entity;
  readonly priority: number;
  readonly ordering: "declared" | "newest" | "oldest";
};

type ImageRoutingPolicy = {
  readonly candidateFields: readonly string[];
  readonly temporalFields: readonly string[];
  readonly captureDayFilter: string | null;
  readonly lifecycleFilters: readonly (
    | { readonly field: string; readonly equals: string | boolean }
    | { readonly field: string; readonly oneOf: readonly (string | boolean)[] }
  )[];
  readonly signals: {
    readonly ocrFields: readonly string[];
    readonly classifierLabels: readonly string[];
  };
  readonly visualEvidence: readonly ImageVisualEvidenceBinding[];
  readonly abstention: {
    readonly minimumScore: number;
    readonly minimumMargin: number;
  };
  readonly category: PhotoCategoryKey;
};

export type ImagePolicy = {
  readonly storage: ImageStorage;
  readonly excludedDisplayPurpose: "label" | null;
  readonly preserveGalleryProjection: boolean;
  readonly displaySources: readonly ImageDisplayBinding[];
  readonly ingress: readonly ImageIngressRoute[];
  readonly routing: ImageRoutingPolicy | null;
};

export type PhotoCategory = {
  readonly key: PhotoCategoryKey;
  readonly label: string;
  readonly emoji: string;
  readonly classifierLabels: readonly string[];
  readonly entities: readonly Entity[];
};
