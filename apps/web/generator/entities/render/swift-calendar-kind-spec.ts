import {
  CALENDAR_KIND_SPECS,
  type CalendarKindSpec,
} from "@cubby/schemas/calendar-kind-spec";
import { generatedHeader } from "../../artifacts.ts";
import type { EntityArtifacts } from "../declarations.ts";

const swiftString = (value: string): string => JSON.stringify(value);

/** A colour token's asset in `Assets.xcassets`: `domain-cook` is `DomainCook`. */
const assetName = (token: string): string =>
  token
    .split("-")
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join("");

const swiftColor = (token: string): string =>
  `ColorToken(token: ${swiftString(token)}, asset: ${swiftString(assetName(token))})`;

const swiftSpec = (kind: string, spec: CalendarKindSpec): string => {
  const priority =
    spec.priority.rule === "fixed"
      ? `.fixed(${spec.priority.value})`
      : `.spend(base: ${spec.priority.base}, halfAt: ${spec.priority.halfAt})`;
  const planned = spec.plannedColorTokens;
  return [
    `        ${swiftString(kind)}: CalendarKindSpec(`,
    `            sectionOrder: ${spec.sectionOrder},`,
    `            color: ${swiftColor(spec.colorToken)},`,
    `            plannedColor: ${planned ? swiftColor(planned.planned) : "nil"},`,
    `            overdueColor: ${planned ? swiftColor(planned.overdue) : "nil"},`,
    `            dashed: .${spec.dashed},`,
    `            priority: ${priority}`,
    "        ),",
  ].join("\n");
};

/**
 * Renders the calendar kind table (`CALENDAR_KIND_SPECS`) and its evaluator
 * for the native app, which must not restate either.
 */
export const renderSwiftCalendarKindSpec = (): EntityArtifacts[] => [
  {
    relativePath:
      "apps/apple/CubbyKit/Sources/CubbyKit/Generated/CalendarKindSpec.swift",
    source:
      generatedHeader +
      `// swift-format-ignore-file

/// How each calendar kind draws: its colour, when its edge is dashed, how it ranks for a
/// lane, and where its section sits in a day's list (\`CALENDAR_KIND_SPECS\` in
/// \`packages/schemas/src/calendar-kind-spec.ts\`, shared with the web client).
public struct CalendarKindSpec: Hashable, Sendable {
    /// A design token and the colour asset generated from it.
    public struct ColorToken: Hashable, Sendable {
        public let token: String
        public let asset: String
    }

    public enum Dashed: String, Hashable, Sendable {
        case never, planned, eta
    }

    public enum Priority: Hashable, Sendable {
        case fixed(Double)
        /// \`base + amount / (amount + halfAt)\` over the absolute cost.
        case spend(base: Double, halfAt: Double)
    }

    /// Planned spend that is still ahead, or past its date and unpaid.
    public enum PlannedState: String, Hashable, Sendable {
        case planned, overdue
    }

    /// The facts about one item that the table's rules read (\`calendarItemFacts\`).
    public struct Facts: Hashable, Sendable {
        public var planned: PlannedState?
        /// A delivery estimate rather than a delivery.
        public var eta: Bool
        public var cost: Double?

        public init(planned: PlannedState? = nil, eta: Bool = false, cost: Double? = nil) {
            self.planned = planned
            self.eta = eta
            self.cost = cost
        }
    }

    public struct Event: Hashable, Sendable {
        public let color: ColorToken
        public let dashed: Bool
        /// Higher takes a lane first and lists first within a day.
        public let priority: Double
    }

    /// Lower sorts first: among items that start the same day, and between a day's sections.
    public let sectionOrder: Int
    public let color: ColorToken
    public let plannedColor: ColorToken?
    public let overdueColor: ColorToken?
    public let dashed: Dashed
    public let priority: Priority

    /// Mirrors \`calendarKindEvent\`.
    public func event(_ facts: Facts) -> Event {
        let stateColor: ColorToken? =
            switch facts.planned {
            case .planned: plannedColor
            case .overdue: overdueColor
            case nil: nil
            }
        let isDashed =
            switch dashed {
            case .never: false
            case .planned: facts.planned != nil
            case .eta: facts.eta
            }
        let amount = abs(facts.cost ?? 0)
        let rank =
            switch priority {
            case .fixed(let value): value
            case .spend(let base, let halfAt): base + amount / (amount + halfAt)
            }
        return Event(color: stateColor ?? color, dashed: isDashed, priority: rank)
    }

    /// Keyed by \`CalendarItem.kind\`.
    public static let byKind: [String: CalendarKindSpec] = [
${Object.entries(CALENDAR_KIND_SPECS)
  .map(([kind, spec]) => swiftSpec(kind, spec))
  .join("\n")}
    ]
}
`,
  },
];
