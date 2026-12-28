"use client";

import { ArrowDown, ArrowUp, ChevronsUpDown } from "lucide-react";
import { createContext, useContext, useId, type ComponentProps, type FocusEvent, type ReactNode } from "react";
import { cn } from "../lib/cn";

type Density = "compact" | "comfortable";
interface TableContext { density: Density; stickyHeader: boolean }
const Ctx = createContext<TableContext>({ density: "comfortable", stickyHeader: true });

const rowHeight = { comfortable: "h-row", compact: "h-[calc(var(--size-row)-8px)]" } as const;

/** A first column that stays in view when the table scrolls sideways. It needs an opaque fill. */
const pinnedEdge = "sticky left-0 border-r border-r-default";

/**
 * The browser counts a control hidden under a sticky cell as already in view, so it is
 * scrolled clear here, after the browser has done its own scrolling.
 */
function keepClear(event: FocusEvent<HTMLDivElement>) {
  const region = event.currentTarget;
  const target = event.target;
  const cell = target.closest("th, td");
  if (!cell) return;
  requestAnimationFrame(() => {
    const box = target.getBoundingClientRect();
    const head = region.querySelector("thead th");
    if (head && getComputedStyle(head).position === "sticky" && !cell.closest("thead")) {
      const under = head.getBoundingClientRect().bottom - box.top;
      if (under > 0) region.scrollTop -= under;
    }
    const pinned = region.querySelector("[data-pinned]");
    if (pinned && !cell.hasAttribute("data-pinned")) {
      const under = pinned.getBoundingClientRect().right - box.left;
      if (under > 0) region.scrollLeft -= under;
    }
  });
}

export interface TableProps extends ComponentProps<"table"> {
  /** Names the scroll region for assistive technology. */
  label: string;
  density?: Density;
  /** Keeps the header visible while the body scrolls. Give the region a height with regionClassName. */
  stickyHeader?: boolean;
  regionClassName?: string;
}

/** The wrapper scrolls in both directions and is focusable, so keyboard users can reach clipped columns. */
export function Table({ label, density = "comfortable", stickyHeader = true, className, regionClassName, ...props }: TableProps) {
  return (
    <Ctx value={{ density, stickyHeader }}>
      <div
        role="region"
        aria-label={label}
        // A scrollable region must be keyboard reachable.
        tabIndex={0}
        onFocus={keepClear}
        // Positioned, so that absolutely positioned content in a cell scrolls with it and cannot widen the page.
        className={cn("focus-ring-inset relative max-w-full overflow-auto rounded-card border border-subtle bg-surface", regionClassName)}
      >
        <table className={cn("w-full border-separate border-spacing-0 text-left text-body text-primary", className)} {...props} />
      </div>
    </Ctx>
  );
}

export const TableHeader = (props: ComponentProps<"thead">) => <thead {...props} />;
export const TableBody = (props: ComponentProps<"tbody">) => <tbody {...props} />;

export function TableCaption({ className, ...props }: ComponentProps<"caption">) {
  return <caption className={cn("caption-bottom px-3 py-2 text-left text-caption text-secondary", className)} {...props} />;
}

export interface TableRowProps extends ComponentProps<"tr"> {
  selected?: boolean;
}
export function TableRow({ selected = false, className, ...props }: TableRowProps) {
  return (
    <tr
      aria-selected={selected || undefined}
      data-state={selected ? "selected" : undefined}
      className={cn(
        "group/row transition-state hover:bg-table-row-hover data-[state=selected]:bg-table-row-selected",
        className,
      )}
      {...props}
    />
  );
}

type SortDirection = "ascending" | "descending" | "none";
export interface TableHeadProps extends ComponentProps<"th"> {
  numeric?: boolean;
  /** Current sort of this column. Setting it, with onSort, makes the header a button. */
  sort?: SortDirection;
  onSort?: () => void;
  /** Keeps this first column in view. Set it on the matching cells too. */
  pinned?: boolean;
  /** A second control beside the label, such as help. It stays out of the column's name. */
  hint?: ReactNode;
}

export function TableHead({ numeric, sort, onSort, pinned, hint, className, children, ...props }: TableHeadProps) {
  const { density, stickyHeader } = useContext(Ctx);
  const SortIcon = sort === "ascending" ? ArrowUp : sort === "descending" ? ArrowDown : ChevronsUpDown;
  const nameId = useId();
  const label = onSort ? (
    <button
      id={nameId}
      type="button"
      onClick={onSort}
      className={cn(
        "focus-ring-inset transition-state -mx-1 inline-flex min-h-6 cursor-pointer items-center gap-1 rounded-item px-1 font-medium hover:text-primary [&_svg]:size-3.5 [&_svg]:shrink-0",
        numeric ? "flex-row-reverse text-right" : "text-left",
      )}
    >
      {children}
      <SortIcon aria-hidden className={cn(sort === "none" || !sort ? "text-muted" : "text-primary")} />
    </button>
  ) : (
    <span id={nameId}>{children}</span>
  );
  return (
    <th
      scope="col"
      data-pinned={pinned || undefined}
      aria-labelledby={hint ? nameId : undefined}
      aria-sort={onSort ? (sort ?? "none") : undefined}
      className={cn(
        "border-b border-default bg-table-header-bg px-3 first:border-l-2 first:border-l-transparent text-label font-medium text-secondary",
        rowHeight[density],
        stickyHeader && "sticky top-0 z-10",
        pinned && cn(pinnedEdge, "z-20"),
        numeric ? "text-right" : "text-left",
        className,
      )}
      {...props}
    >
      {hint ? (
        <span className="inline-flex items-center gap-0.5">
          {label}
          {hint}
        </span>
      ) : (
        label
      )}
    </th>
  );
}

export interface TableCellProps extends ComponentProps<"td"> {
  /** Right-aligned with tabular figures so digits line up. */
  numeric?: boolean;
  /** Keeps this first column in view. Set it on the matching header too. */
  pinned?: boolean;
  /** The cell that names its row: rendered as a row header. */
  rowHeader?: boolean;
}
export function TableCell({ numeric, pinned, rowHeader, className, ...props }: TableCellProps) {
  const { density } = useContext(Ctx);
  const Cell = rowHeader ? "th" : "td";
  return (
    <Cell
      scope={rowHeader ? "row" : undefined}
      data-pinned={pinned || undefined}
      className={cn(
        "border-b border-subtle px-3 first:border-l-2 first:border-l-transparent group-data-[state=selected]/row:first:border-l-accent-interactive",
        rowHeight[density],
        // Height is a minimum for a cell, so this padding only shows when content wraps to more than one line.
        density === "compact" ? "py-0.5" : "py-2",
        numeric && "text-right tabular-nums",
        rowHeader && "text-left font-regular",
        pinned && cn(pinnedEdge, "z-[1] bg-surface group-hover/row:bg-table-row-hover group-data-[state=selected]/row:bg-table-row-selected"),
        className,
      )}
      {...props}
    />
  );
}
