/** The slice of an ECharts instance the cursor sync drives. */
export interface SyncableChart {
  dispatchAction(action: { type: string } & Record<string, unknown>): void;
  isDisposed(): boolean;
  getHeight(): number;
  convertToPixel(finder: { xAxisIndex: number }, value: number): number;
}

/** Category index for an `updateAxisPointer` event on the x axis. */
export function axisPointerIndex(event: unknown): number | undefined {
  const { axesInfo } = (event ?? {}) as {
    axesInfo?: { axisDim: string; value: unknown }[];
  };
  const index = axesInfo?.find((axis) => axis.axisDim === "x")?.value;
  return typeof index === "number" && Number.isInteger(index)
    ? index
    : undefined;
}

/** Inclusive category range of a finished lineX brush, or undefined. */
export function brushRange(event: unknown): [number, number] | undefined {
  const { areas } = (event ?? {}) as {
    areas?: { coordRange?: unknown }[];
  };
  const range = areas?.[0]?.coordRange;
  if (!Array.isArray(range) || range.length < 2) return undefined;
  const [a, b] = range;
  if (typeof a !== "number" || typeof b !== "number") return undefined;
  const start = Math.max(0, Math.round(Math.min(a, b)));
  const end = Math.max(0, Math.round(Math.max(a, b)));
  return [start, end];
}

/** A valid bucket index, or null for "no cursor". */
export function normalizeBucket(index: number | null | undefined) {
  return index != null && Number.isInteger(index) && index >= 0 ? index : null;
}

/**
 * Compute the next bucket index for keyboard navigation.
 * Returns `undefined` when the key is unhandled or `count <= 0`, `null` on Escape.
 */
export function stepBucketIndex(
  current: number | null,
  count: number,
  key: string,
): number | null | undefined {
  if (count <= 0) return undefined;
  switch (key) {
    case "ArrowLeft":
      return current === null ? count - 1 : Math.max(0, current - 1);
    case "ArrowRight":
      return current === null ? 0 : Math.min(count - 1, current + 1);
    case "Home":
      return 0;
    case "End":
      return count - 1;
    case "Escape":
      return null;
    default:
      return undefined;
  }
}

/** Read an explicit `axisPointer.triggerOn` from an ECharts option, if any. */
export function extractAxisPointerTriggerOn(
  option: unknown,
): string | undefined {
  if (!option || typeof option !== "object") return undefined;
  const ap = (option as { axisPointer?: unknown }).axisPointer;
  if (!ap || typeof ap !== "object" || Array.isArray(ap)) return undefined;
  const triggerOn = (ap as { triggerOn?: unknown }).triggerOn;
  return typeof triggerOn === "string" ? triggerOn : undefined;
}

/**
 * Makes one ECharts instance follow a React-owned cursor without feedback:
 * `apply` drives `showTip`/`highlight` (or `hideTip`) and remembers what it
 * showed; `report` filters axis-pointer events so the chart's echo of a
 * programmatic tip never re-enters the cursor as a user move.
 */
export class BucketSync {
  private synced: number | null = null;
  private syncing = false;

  /** The currently synced bucket index, or null when cleared. */
  current(): number | null {
    return this.synced;
  }

  /** Forget the shown bucket (a new option dropped the tip). */
  reset() {
    this.synced = null;
  }

  /** Show `next` on the chart; a no-op when it already shows it. */
  apply(chart: SyncableChart, next: number | null) {
    if (chart.isDisposed() || next === this.synced) return;
    this.syncing = true;
    try {
      if (this.synced !== null) {
        chart.dispatchAction({ type: "downplay", dataIndex: this.synced });
      }
      if (next === null) {
        // hideTip only hides the tooltip, leaving a peer's axis pointer visible.
        chart.dispatchAction({
          type: "updateAxisPointer",
          currTrigger: "leave",
        });
        chart.dispatchAction({ type: "hideTip" });
      } else {
        const height = chart.getHeight();
        const x = chart.convertToPixel({ xAxisIndex: 0 }, next);
        if (height > 0 && Number.isFinite(x)) {
          chart.dispatchAction({
            type: "showTip",
            // A gap on the first series has no y coordinate. Anchor to the axis.
            x,
            y: height / 2,
          });
        } else if (height > 0) {
          chart.dispatchAction({
            type: "showTip",
            seriesIndex: 0,
            dataIndex: next,
          });
        }
        chart.dispatchAction({ type: "highlight", dataIndex: next });
      }
    } finally {
      this.syncing = false;
    }
    this.synced = next;
  }

  /** The user-moved bucket in an axis-pointer event, or undefined for an echo. */
  report(event: unknown): number | undefined {
    if (this.syncing) return undefined;
    const index = axisPointerIndex(event);
    return index === undefined || index === this.synced ? undefined : index;
  }
}
