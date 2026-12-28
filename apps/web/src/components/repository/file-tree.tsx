'use client';
// The WAI-ARIA tree, drawn as a flat list of the rows inside open folders.
import { ChevronDown, ChevronRight, File, Folder } from 'lucide-react';
import { memo, useEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent } from 'react';
import { cn } from '@/components/ui/lib/cn';
import { ancestorKeys, buildTree, folderKeys, treeKey, visibleRows, type TreeFile } from '@/lib/file-tree';

const NONE: ReadonlySet<string> = new Set();

export const rowSelector = (key: string) => `[data-key="${CSS.escape(key)}"]`;

export function FileTree({ files, filter, selected, onOpen }: {
  /** Already filtered. */
  files: TreeFile[];
  /** The filter that chose them: while there is one, every folder starts open. */
  filter: string;
  selected: string | null;
  onOpen: (path: string) => void;
}) {
  const tree = useMemo(() => buildTree(files), [files]);
  const allFolders = useMemo(() => (filter ? folderKeys(tree) : []), [tree, filter]);
  const [open, setOpen] = useState(() => new Set(selected ? ancestorKeys(selected) : []));
  const [shut, setShut] = useState<{ filter: string; keys: ReadonlySet<string> }>({ filter: '', keys: NONE });
  const [active, setActive] = useState(selected);
  const box = useRef<HTMLDivElement>(null);

  // A file opened from elsewhere (a link, Back) is shown in the tree.
  const [seen, setSeen] = useState(selected);
  if (seen !== selected) {
    setSeen(selected);
    if (selected) {
      setActive(selected);
      setOpen((now) => new Set([...now, ...ancestorKeys(selected)]));
    }
  }

  const closedWhileFiltering = shut.filter === filter ? shut.keys : NONE;
  const rows = useMemo(
    () => visibleRows(tree, filter ? new Set(allFolders.filter((key) => !closedWhileFiltering.has(key))) : open),
    [tree, filter, allFolders, closedWhileFiltering, open],
  );
  // Exactly one row is in the tab order.
  const has = (key: string | null) => rows.some((r) => r.node.key === key);
  const tabbable = has(active) ? active : has(selected) ? selected : rows[0]?.node.key;

  // Only when the tree first appears: afterwards the reader's scroll position is theirs.
  const first = useRef(selected);
  useEffect(() => {
    if (first.current) box.current?.querySelector(rowSelector(first.current))?.scrollIntoView({ block: 'nearest' });
  }, []);

  function toggle(key: string) {
    const flip = (set: ReadonlySet<string>) => {
      const next = new Set(set);
      if (!next.delete(key)) next.add(key);
      return next;
    };
    if (filter) setShut({ filter, keys: flip(closedWhileFiltering) });
    else setOpen(flip);
  }

  function focus(key: string) {
    setActive(key);
    box.current?.querySelector<HTMLElement>(rowSelector(key))?.focus();
  }

  const keyOf = (target: EventTarget) => (target as HTMLElement).closest<HTMLElement>('[data-key]')?.dataset.key;

  function onKeyDown(event: KeyboardEvent) {
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    const action = treeKey(rows, rows.findIndex((r) => r.node.key === keyOf(event.target)), event.key);
    if (!action) return;
    event.preventDefault();
    if (action.type === 'focus') focus(action.key);
    else if (action.type === 'toggle') toggle(action.key);
    else onOpen(action.key);
  }

  function onClick(event: MouseEvent) {
    const key = keyOf(event.target);
    const row = rows.find((r) => r.node.key === key);
    if (!row) return;
    focus(row.node.key);
    if (row.expanded === undefined) onOpen(row.node.key);
    else toggle(row.node.key);
  }

  return (
    <div ref={box} role="tree" aria-label="Files" onKeyDown={onKeyDown} onClick={onClick} className="py-1">
      {rows.map(({ node, level, posinset, setsize, expanded }) => (
        <Row
          key={node.key}
          id={node.key}
          name={node.name}
          level={level}
          posinset={posinset}
          setsize={setsize}
          expanded={expanded}
          selected={node.key === selected}
          tabbable={node.key === tabbable}
        />
      ))}
    </div>
  );
}

// Memoized, so that moving focus renders two rows and not every one.
const Row = memo(function Row({ id, name, level, posinset, setsize, expanded, selected, tabbable }: {
  id: string;
  name: string;
  level: number;
  posinset: number;
  setsize: number;
  expanded: boolean | undefined;
  selected: boolean;
  tabbable: boolean;
}) {
  const Chevron = expanded ? ChevronDown : ChevronRight;
  const Icon = expanded === undefined ? File : Folder;
  return (
    <div
      role="treeitem"
      data-key={id}
      aria-level={level}
      aria-posinset={posinset}
      aria-setsize={setsize}
      aria-expanded={expanded}
      aria-selected={selected}
      tabIndex={tabbable ? 0 : -1}
      // content-visibility spares the browser the layout of rows that are scrolled away.
      className={cn(
        'focus-ring-inset transition-state flex min-h-control-md cursor-pointer items-start gap-1.5 py-1.5 pr-2 text-body [contain-intrinsic-size:auto_2rem] [content-visibility:auto]',
        selected ? 'bg-accent-subtle text-primary' : 'text-secondary hover:bg-hover hover:text-primary',
      )}
      // Deep nesting stops indenting, so a name keeps room on a phone.
      style={{ paddingInlineStart: `${0.5 + Math.min(level - 1, 8) * 0.875}rem` }}
    >
      {expanded === undefined ? <span aria-hidden className="size-4 shrink-0" /> : <Chevron aria-hidden className="mt-0.5 size-4 shrink-0 text-muted" />}
      <Icon aria-hidden className="mt-0.5 size-4 shrink-0 text-muted" />
      <span className="min-w-0 whitespace-pre-wrap [overflow-wrap:anywhere]">{name}</span>
    </div>
  );
});
