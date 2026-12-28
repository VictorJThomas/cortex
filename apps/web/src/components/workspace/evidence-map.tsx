'use client';
// The evidence as a nested list of folders, files and symbols, with the "contains" lines
// drawn behind it. The list says everything; the lines are decoration.
import { BookOpen, Quote, Search, SearchX } from 'lucide-react';
import { Component, createRef, useState, type ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { Button } from '@/components/ui/button';
import { cn } from '@/components/ui/lib/cn';
import type { Evidence } from '@/lib/evidence';
import { holdShift, layoutEvidence, MAX_FILES, NAME_LINE, ordinal, reasonFor, scrollRoom, SIZE, splitMiddle, type Drawing } from '@/lib/evidence-layout';

export type EvidenceMapProps = {
  /** In display order: best rank first. */
  evidence: Evidence[];
  citedIds: ReadonlySet<string>;
  selectedId: string | null;
  /** Results of the selected tool step. */
  stepIds: ReadonlySet<string>;
  onSelect: (evidenceId: string, elementId: string) => void;
};

/** `text` is read out; `word` gives way on a narrow map, where the icon and `rank` remain. */
type Mark = { text: string; word: string; rank?: string; Icon: typeof Quote; className: string };

function marks(e: Evidence, cited: boolean): Mark[] {
  const list: Mark[] = [];
  if (cited) list.push({ text: 'cited', word: 'Cited', Icon: Quote, className: 'font-medium text-primary' });
  if (e.read) list.push({ text: 'read', word: 'Read', Icon: BookOpen, className: 'text-secondary' });
  if (e.hits.length) {
    const rank = ordinal(Math.min(...e.hits.map((h) => h.rank)));
    list.push({ text: `found ${rank}`, word: 'Found', rank, Icon: Search, className: 'text-secondary' });
  } else if (!e.read) {
    list.push({ text: 'lines not retrieved', word: 'Lines not retrieved', Icon: SearchX, className: 'text-status-warning-text' });
  }
  return list;
}

const range = (e: Evidence) => `${e.startLine}–${e.endLine}`;

export function EvidenceMap({ evidence, citedIds, selectedId, stepIds, onSelect }: EvidenceMapProps) {
  const [expanded, setExpanded] = useState(false);
  const [focusedId, setFocusedId] = useState<string | null>(null);
  const [said, setSaid] = useState('');
  // A focused row left out of the collapsed list would drop the focus to the page.
  const pinned = new Set([...citedIds, ...stepIds, ...[selectedId, focusedId].filter((id) => id !== null)]);
  const layout = layoutEvidence(evidence, { pinned, expanded });
  const selected = evidence.find((e) => e.id === selectedId);
  const why = selected && reasonFor(selected);
  const unretrieved = evidence.some((e) => !e.read && !e.hits.length);

  // The files that appear can be anywhere in the list, so focus goes to the first of them.
  function toggle(button: HTMLButtonElement) {
    const before = new Set(layout.folders.flatMap((f) => f.files.map((file) => file.path)));
    flushSync(() => {
      setExpanded(!expanded);
      setSaid(expanded ? '' : `${layout.hidden} more ${layout.hidden === 1 ? 'file' : 'files'} shown`);
    });
    if (expanded) {
      // Collapsing is the reader's own move: no room is kept for where they were.
      button.parentElement!.style.paddingBottom = '';
      return button.scrollIntoView({ block: 'nearest' });
    }
    const added = [...button.parentElement!.querySelectorAll<HTMLButtonElement>('button[data-path]')]
      .find((el) => !before.has(el.dataset.path!));
    added?.focus();
  }

  return (
    <HoldPlace>
      <Legend unretrieved={unretrieved} />

      <div className="relative">
        <Lines drawing={layout.tree} width={SIZE.indent * 3} className="@[31rem]:hidden" />
        <Lines drawing={layout.columns} width={SIZE.columns[2]} className="hidden @[31rem]:block" />
        <ul aria-label="Evidence by file" className="flex flex-col gap-2">
          {layout.folders.map((folder) => (
            <li key={folder.path} className="flex min-w-0 flex-col @[31rem]:flex-row @[31rem]:items-start @[31rem]:gap-3">
              <Node
                kind="Folder"
                path={folder.path || 'Repository root'}
                text={folder.path || 'Root folder'}
                wrap
                className={cn('text-caption text-secondary @[31rem]:w-32', !folder.path && 'font-sans')}
              />
              <ul className="min-w-0 pl-4 @[31rem]:flex-1 @[31rem]:pl-0">
                {folder.files.map((file) => (
                  <li key={file.path} className="flex min-w-0 flex-col @[31rem]:flex-row @[31rem]:items-start @[31rem]:gap-3">
                    <Node kind="File" path={file.path} text={file.label} wrap={file.label.length > NAME_LINE} className="text-label font-medium text-primary @[31rem]:w-34" />
                    <ul className="min-w-0 pl-4 @[31rem]:flex-1 @[31rem]:pl-0">
                      {file.items.map((e) => {
                        const pressed = e.id === selectedId;
                        const id = `map-${e.id}`;
                        const states = marks(e, citedIds.has(e.id));
                        const inStep = stepIds.has(e.id);
                        const name = e.symbol ?? `Lines ${range(e)}`;
                        return (
                          <li key={e.id} className="min-w-0">
                            <button
                              type="button"
                              id={id}
                              data-path={e.path}
                              data-row={e.id}
                              aria-pressed={pressed}
                              title={`${e.path}, lines ${range(e)}`}
                              onClick={() => onSelect(e.id, id)}
                              onFocus={() => setFocusedId(e.id)}
                              onBlur={(event) => {
                                // The row taking over is pinned at once: letting go first could remove
                                // the file the two share. Leaving the window keeps the pin where it is.
                                const next = event.relatedTarget instanceof HTMLElement ? event.relatedTarget.dataset.row : undefined;
                                if (next) setFocusedId(next);
                                else if (document.activeElement !== event.currentTarget) setFocusedId(null);
                              }}
                              className={cn(
                                // The margin keeps a focused row clear of the reason stuck to the bottom.
                                // Forced colours paint transparent borders, so there the resting border is the background.
                                'focus-ring-inset transition-state relative flex h-12 w-full min-w-0 cursor-pointer scroll-mb-24 flex-col justify-center overflow-hidden rounded-item border border-transparent px-2 text-left hover:bg-hover forced-colors:border-[color:Canvas]',
                                inStep && 'border-dashed border-accent-interactive forced-colors:border-[color:CanvasText]',
                                pressed && 'border-solid border-accent-interactive bg-accent-subtle hover:bg-accent-subtle forced-colors:border-[color:Highlight]',
                              )}
                            >
                              <span className="sr-only">
                                {[e.symbol, `lines ${range(e)}`].filter(Boolean).join(', ')}, in {e.path}, {states.map((s) => s.text).join(', ')}
                                {inStep && ', in the selected step'}
                              </span>
                              <span aria-hidden className="flex w-full min-w-0 items-baseline gap-2">
                                <span className="min-w-0 truncate font-mono text-label text-primary">{name}</span>
                                {e.symbol && (
                                  <span className={cn('shrink-0 text-caption tabular-nums', pressed ? 'text-secondary' : 'text-muted')}>{range(e)}</span>
                                )}
                              </span>
                              <span aria-hidden className="flex gap-2 whitespace-nowrap">
                                {states.map(({ word, rank, Icon, className }) => (
                                  <span key={word} className={cn('inline-flex items-center gap-1 text-caption tabular-nums', className)}>
                                    <Icon className="size-3.5 shrink-0" />
                                    {/* In rem, so larger text drops the words before the icons run out of room. */}
                                    <span className="@max-[15rem]:hidden">{word}</span>
                                    {rank}
                                  </span>
                                ))}
                              </span>
                            </button>
                          </li>
                        );
                      })}
                    </ul>
                  </li>
                ))}
              </ul>
            </li>
          ))}
        </ul>
      </div>

      {(layout.hidden > 0 || (expanded && layout.total > MAX_FILES)) && (
        <Button variant="ghost" size="sm" aria-expanded={expanded} className="mt-2" onClick={(event) => toggle(event.currentTarget)}>
          {expanded ? 'Show fewer files' : `Show ${layout.hidden} more ${layout.hidden === 1 ? 'file' : 'files'}`}
        </Button>
      )}

      <p role="status" className="sr-only">{said}</p>

      {selected && why && (
        <div className="sticky -bottom-3 z-10 -mx-2 mt-3 border-t border-subtle bg-surface px-4 py-2 text-caption">
          <p className="truncate font-medium text-secondary">
            Why <span className="font-mono">{selected.symbol ?? `${selected.path.slice(selected.path.lastIndexOf('/') + 1)}:${range(selected)}`}</span>
          </p>
          <p className="break-words text-muted">{why.summary}</p>
          {why.query !== null && (
            <p className="line-clamp-2 break-words text-muted" title={why.query}>For “{why.query}”</p>
          )}
        </div>
      )}
    </HoldPlace>
  );
}

type Held = { box: HTMLElement; rows: { row: HTMLElement; top: number }[] } | null;

/**
 * Keeps what the reader is looking at in place while results arrive above it: the selected
 * row if it is in view, else the rows they have scrolled to. A class, because only this
 * lifecycle reads positions before React changes the DOM.
 */
class HoldPlace extends Component<{ children: ReactNode }> {
  private root = createRef<HTMLDivElement>();
  private unwatch = () => {};

  private scrollBox(): HTMLElement | null {
    let box = this.root.current?.parentElement ?? null;
    while (box && !['auto', 'scroll'].includes(getComputedStyle(box).overflowY)) box = box.parentElement;
    return box;
  }

  /** The blank space kept under the map, and the height of everything else in the pane. */
  private measure(box: HTMLElement, root: HTMLDivElement) {
    const room = parseFloat(root.style.paddingBottom) || 0;
    // Not scrollHeight: that is never less than the pane, however little is in it.
    const end = root.getBoundingClientRect().bottom - box.getBoundingClientRect().top + box.scrollTop;
    return { room, content: Math.round(end + parseFloat(getComputedStyle(box).paddingBottom) - room) };
  }

  private setRoom(root: HTMLDivElement, room: number, next: number) {
    if (next !== room) root.style.paddingBottom = next ? `${next}px` : '';
  }

  /** Gives back the room the reader's position no longer needs. It only ever shrinks here. */
  private trim = (box: HTMLElement) => {
    const root = this.root.current;
    if (!root || !box.clientHeight || !root.style.paddingBottom) return;
    const { room, content } = this.measure(box, root);
    this.setRoom(root, room, Math.min(room, scrollRoom(box.scrollTop, content, box.clientHeight)));
  };

  componentDidMount() {
    const box = this.scrollBox();
    if (!box) return;
    const trim = () => this.trim(box);
    const resized = new ResizeObserver(trim);
    resized.observe(box);
    box.addEventListener('scroll', trim, { passive: true });
    this.unwatch = () => {
      resized.disconnect();
      box.removeEventListener('scroll', trim);
    };
  }

  componentWillUnmount() {
    this.unwatch();
  }

  getSnapshotBeforeUpdate(): Held {
    const box = this.scrollBox();
    // A hidden pane has no height, and nothing in it to hold.
    if (!box?.clientHeight) return null;
    const view = box.getBoundingClientRect();
    const visible = [...this.root.current!.querySelectorAll<HTMLElement>('button[data-path]')]
      .map((row) => ({ row, rect: row.getBoundingClientRect() }))
      .filter(({ rect }) => rect.bottom > view.top && rect.top < view.bottom);
    const selected = visible.filter(({ row }) => row.getAttribute('aria-pressed') === 'true');
    // At the very top with nothing selected, new results should simply appear.
    const held = selected.length ? selected : box.scrollTop > 0 ? visible : [];
    return { box, rows: held.map(({ row, rect }) => ({ row, top: rect.top - view.top })) };
  }

  componentDidUpdate(_props: unknown, _state: unknown, held: Held) {
    const root = this.root.current;
    if (!held || !root) return;
    const view = held.box.getBoundingClientRect();
    const shift = holdShift(
      held.rows
        .filter(({ row }) => row.isConnected)
        .map(({ row, top }) => row.getBoundingClientRect().top - view.top - top),
    );
    // Writing the scroll position, even the same one, stops a smooth scroll in its tracks.
    if (Math.abs(shift) < 0.5) return this.trim(held.box);
    const target = held.box.scrollTop + shift;
    const { room, content } = this.measure(held.box, root);
    this.setRoom(root, room, scrollRoom(target, content, held.box.clientHeight));
    held.box.scrollTo({ top: target });
  }

  render() {
    // Native scroll anchoring is off because this does it; both together would move twice.
    return <div ref={this.root} className="@container [overflow-anchor:none]">{this.props.children}</div>;
  }
}

function Legend({ unretrieved }: { unretrieved: boolean }) {
  const entries = [
    { Icon: Quote, text: 'Cited in the answer' },
    { Icon: BookOpen, text: 'Read by the agent' },
    { Icon: Search, text: 'Found by search, with its best rank in any one search' },
    ...(unretrieved ? [{ Icon: SearchX, text: 'Lines not retrieved: cited, but no search or read returned them' }] : []),
  ];
  return (
    <div className="mb-3 px-2 text-caption text-muted">
      <ul aria-label="Legend" className="flex flex-wrap gap-x-3 gap-y-1">
        {entries.map(({ Icon, text }) => (
          <li key={text} className="inline-flex items-center gap-1">
            <Icon aria-hidden className="size-3.5 shrink-0" />
            {text}
          </li>
        ))}
      </ul>
      <p className="mt-1">Lines mean “contains”, not imports or calls.</p>
    </div>
  );
}

function Lines({ drawing, width, className }: { drawing: Drawing; width: number; className: string }) {
  return (
    <svg
      aria-hidden
      focusable="false"
      width={`${width / 16}rem`}
      height={`${drawing.height / 16}rem`}
      viewBox={`0 0 ${width} ${drawing.height}`}
      className={cn('pointer-events-none absolute top-0 left-0 fill-none stroke-(--border-strong)', className)}
    >
      {drawing.lines.map((d) => <path key={d} d={d} />)}
    </svg>
  );
}

/** A folder or file. Its background hides the start of the line, so the line runs from where the text ends. */
function Node({ kind, path, text, wrap, className }: {
  kind: 'Folder' | 'File';
  path: string;
  text: string;
  /** In columns a row is tall enough for the path on two lines. */
  wrap?: boolean;
  className: string;
}) {
  return (
    <p title={path} className={cn('relative flex h-8 min-w-0 shrink-0 items-center font-mono @[31rem]:h-12', className)}>
      <span className="sr-only">{kind} {path}</span>
      <span aria-hidden className="flex max-w-full min-w-0 bg-surface pr-2">
        <Middle text={text} className={wrap ? '@[31rem]:flex-col' : undefined} />
      </span>
    </p>
  );
}

function Middle({ text, className }: { text: string; className?: string }) {
  const [head, tail] = splitMiddle(text);
  return (
    <span className={cn('flex max-w-full min-w-0 whitespace-pre', className)}>
      {head && <span className="min-w-[2ch] truncate">{head}</span>}
      <span className={head ? 'max-w-full shrink-0 truncate' : 'truncate'}>{tail}</span>
    </span>
  );
}
