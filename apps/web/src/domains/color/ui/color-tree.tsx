import type { ColorTreeOut } from "@cubby/schemas/color";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { Link } from "@tanstack/react-router";
import { cn } from "cn";
import {
  type CSSProperties,
  memo,
  useCallback,
  useMemo,
  useState,
} from "react";

import { entityDetailLink } from "~/entity/entities";
import { formatCount } from "~/lib/number-format";
import { MediaCover } from "~/ui/domain/media-cover";

import { BrandPill } from "./brand-pill";
import { ColorEditor, type ColorTarget } from "./color-editor";
import { ColorSwatch } from "./color-swatch";
import {
  type FamilyTree,
  parentRow,
  type TreeColor,
  type TreeWord,
} from "./color-tree-model";

import "./color-tree.css";

const ROW = 62;
/** The middle of a node, from the top of its row. */
const MIDDLE = 25.75;
/** Where every line turns, so a long branch shares one upright. */
const TURN = 11.75;
/** Products a row has room for beside the narrowest chart, and a wide one. */
const SHOWN_PRODUCTS = 4;
const WIDE_PRODUCTS = 8;

const atRow = (row: number) => ({ "--at": row }) as CSSProperties;

/** A line from the parent's row to this item's, both counted from its top. */
function BranchLine({
  parent,
  child,
  width,
}: {
  parent: number;
  child: number;
  width: number;
}) {
  const from = parent * ROW + MIDDLE;
  const to = child * ROW + MIDDLE;
  const drop = to - from;
  const bend = Math.sign(drop) * Math.min(8, Math.abs(drop) / 2);
  const radius = Math.abs(bend);
  return (
    <svg
      aria-hidden="true"
      className="ct-line"
      width={width}
      style={{ left: -width }}
    >
      <path
        d={
          drop === 0
            ? `M0 ${to}H${width}`
            : `M0 ${from}H${TURN - radius}Q${TURN} ${from} ${TURN} ${from + bend}V${to - bend}Q${TURN} ${to} ${TURN + radius} ${to}H${width}`
        }
      />
    </svg>
  );
}

function Products({ color }: { color: TreeColor }) {
  const shown = color.products.slice(0, WIDE_PRODUCTS);
  const more = [
    { shown: SHOWN_PRODUCTS, className: "ct-narrow" },
    { shown: WIDE_PRODUCTS, className: "ct-wide" },
  ].map((size) => ({
    className: size.className,
    count: color.productCount - Math.min(size.shown, shown.length),
  }));
  if (color.productCount === 0) return null;
  return (
    <ul className="ct-products" aria-label="Products">
      {shown.map((product, index) => (
        <li
          key={product.id}
          className={cn("shrink-0", index >= SHOWN_PRODUCTS && "ct-wide")}
        >
          <Link
            {...entityDetailLink("product", product.id)}
            aria-label={
              product.own ? `${product.name}, has its own shade` : product.name
            }
            className={cn(
              "ct-hit relative block rounded-well focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
              product.own && "ct-own",
            )}
          >
            <MediaCover
              images={product.photoUrl ? [{ url: product.photoUrl }] : []}
              entityKind="product"
              size={40}
              previewMeta={{ title: product.name }}
            />
          </Link>
        </li>
      ))}
      {more.map(({ className, count }) =>
        count > 0 ? (
          <li
            key={className}
            className={cn(
              "shrink-0 text-xs text-muted-foreground tabular-nums",
              className,
            )}
          >
            +{formatCount(count)}
            <span className="sr-only"> more</span>
          </li>
        ) : null,
      )}
    </ul>
  );
}

function ColorRow({
  color,
  line,
  direct = false,
  onEdit,
}: {
  color: TreeColor;
  line: { parent: number; child: number };
  direct?: boolean;
  onEdit: (color: TreeColor) => void;
}) {
  return (
    <li className={cn("ct-item ct-color", direct && "ct-direct")}>
      <BranchLine {...line} width={direct ? 172 : 24} />
      <button
        type="button"
        aria-haspopup="dialog"
        onClick={() => onEdit(color)}
        className="ct-node ct-card ct-hit focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
      >
        <ColorSwatch color={color.shade} size="lg" className="size-7" />
        <span className="grid min-w-0 grid-cols-[minmax(0,1fr)] justify-items-start gap-0.5">
          {color.brand ? (
            <BrandPill brand={color.brand} />
          ) : (
            <span className="text-xs text-muted-foreground">
              {color.shade.families.length === 0
                ? "No brand"
                : direct
                  ? "Shared"
                  : "Other brands"}
            </span>
          )}
          <span className="max-w-full truncate text-sm/4.5 font-medium text-foreground-strong">
            {color.name}
          </span>
        </span>
        <span className="sr-only">
          , {countLabel(color.productCount, "product")}. Edit color
        </span>
      </button>
      <Products color={color} />
    </li>
  );
}

function WordBranch({
  word,
  colors,
  row,
  parent,
  onEditWord,
  onEditColor,
}: {
  word: TreeWord;
  colors: readonly TreeColor[];
  row: number;
  /** The family's row, counted from the top of the family. */
  parent: number;
  onEditWord: (word: TreeWord) => void;
  onEditColor: (color: TreeColor) => void;
}) {
  const own = parentRow(Math.max(1, colors.length));
  return (
    <li className="ct-item ct-word">
      <BranchLine parent={parent - row} child={own} width={24} />
      <button
        type="button"
        aria-haspopup="dialog"
        onClick={() => onEditWord(word)}
        style={atRow(own)}
        className="ct-node ct-card ct-hit focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
      >
        <ColorSwatch color={word.shade} size="lg" className="size-7" />
        <span className="grid min-w-0">
          <span className="truncate text-sm/4.5 font-medium text-foreground-strong">
            {word.name}
          </span>
          <span className="text-xs text-muted-foreground">Shared</span>
        </span>
        <span className="sr-only">. Edit shared color</span>
      </button>
      {colors.length > 0 ? (
        <ul className="ct-branch" aria-label={`Brands using ${word.name}`}>
          {colors.map((color, index) => (
            <ColorRow
              key={color.key}
              color={color}
              line={{ parent: own - index, child: 0 }}
              onEdit={onEditColor}
            />
          ))}
        </ul>
      ) : null}
    </li>
  );
}

const FamilyBranch = memo(function FamilyBranch({
  family,
  onEditWord,
  onEditColor,
}: {
  family: FamilyTree;
  onEditWord: (word: TreeWord) => void;
  onEditColor: (color: TreeColor) => void;
}) {
  const own = parentRow(family.rows);
  const title = family.family ?? "No family";
  return (
    <li className="ct-item ct-family">
      <div className="ct-node" style={atRow(own)}>
        <ColorSwatch
          color={{
            pattern: family.hex ? "solid" : "unknown",
            hexes: family.hex ? [family.hex] : [],
          }}
          size="lg"
          className="size-7"
        />
        <div className="min-w-0">
          <h2 className="text-sm/4.5 font-semibold text-foreground-strong">
            {title}
          </h2>
          <p className="text-xs text-muted-foreground">
            {countLabel(family.count, "product", { formatted: true })}
          </p>
        </div>
      </div>
      <ul className="ct-branch" aria-label={`${title} colors`}>
        {family.branches.map((branch) =>
          branch.kind === "word" ? (
            <WordBranch
              key={branch.word.id}
              word={branch.word}
              colors={branch.colors}
              row={branch.row}
              parent={own}
              onEditWord={onEditWord}
              onEditColor={onEditColor}
            />
          ) : (
            <ColorRow
              key={branch.color.key}
              color={branch.color}
              line={{ parent: own - branch.row, child: 0 }}
              direct
              onEdit={onEditColor}
            />
          ),
        )}
      </ul>
    </li>
  );
});

/** Family → shared word → brand's color → products, with an editor per color. */
export function ColorTree({
  tree,
  families,
}: {
  tree: ColorTreeOut;
  families: readonly FamilyTree[];
}) {
  const [editing, setEditing] = useState<{
    target: ColorTarget;
    open: boolean;
    turn: number;
  }>();
  const edit = useCallback(
    (target: ColorTarget) =>
      setEditing((last) => ({
        target,
        open: true,
        turn: (last?.turn ?? 0) + 1,
      })),
    [],
  );
  const wordById = useMemo(
    () => new Map<string, TreeWord>(tree.words.map((word) => [word.id, word])),
    [tree.words],
  );
  const editWord = useCallback(
    (word: TreeWord) => {
      const uses = tree.colors.filter(({ wordId }) => wordId === word.id);
      edit({
        name: word.name,
        brand: null,
        record: word,
        shade: word.shade,
        typical: null,
        productCount: uses.reduce((sum, use) => sum + use.productCount, 0),
        ownCount: uses.reduce((sum, use) => sum + use.ownCount, 0),
      });
    },
    [edit, tree.colors],
  );
  const editColor = useCallback(
    (color: TreeColor) =>
      edit({
        ...color,
        typical: color.brand
          ? (wordById.get(color.wordId ?? "")?.shade ?? null)
          : null,
      }),
    [edit, wordById],
  );
  return (
    <div className="color-tree">
      <ul className="grid gap-6" aria-label="Colors by family">
        {families.map((family) => (
          <FamilyBranch
            key={family.family ?? "none"}
            family={family}
            onEditWord={editWord}
            onEditColor={editColor}
          />
        ))}
      </ul>
      {editing ? (
        <ColorEditor
          key={editing.turn}
          open={editing.open}
          onOpenChange={(open) =>
            setEditing((last) => last && { ...last, open })
          }
          target={editing.target}
          palette={tree.families}
        />
      ) : null}
    </div>
  );
}
