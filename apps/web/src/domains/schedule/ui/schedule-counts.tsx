export function ScheduleCounts({
  label,
  items,
}: {
  label: string;
  items: readonly { value: number; one?: string; many: string }[];
}) {
  return (
    <ul
      aria-label={label}
      className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 text-xs text-muted-foreground tabular-nums"
    >
      {items.map(({ value, one, many }) => (
        <li key={many} className="inline-flex items-baseline gap-1">
          <span className={value > 0 ? "text-foreground" : undefined}>
            {value}
          </span>
          {value === 1 && one ? one : many}
        </li>
      ))}
    </ul>
  );
}
