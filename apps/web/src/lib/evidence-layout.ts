// The evidence map as data: folders, files and symbols in a fixed order, and the rows and
// lines they are drawn with. Rows have fixed heights, so nothing is ever measured.
import type { Evidence } from './evidence';

export const MAX_FILES = 12;

/** In pixels at a 16px root font size; the component draws them in rem. */
export const SIZE = {
  /** Folder and file rows of the indented tree. */
  label: 32,
  /** A symbol row, and every row of the column layout. */
  item: 48,
  /** Between two folders. */
  group: 8,
  indent: 16,
  /** Where the folder, file and symbol columns start. */
  columns: [0, 140, 288],
} as const;

/** `label` is the name to draw: cut at the start when a neighbour would be drawn the same. */
export type MapFile = { path: string; name: string; label: string; items: Evidence[] };
/** `path` ends in `/`, and is empty for the repository root. */
export type MapFolder = { path: string; files: MapFile[] };
export type MapRow = { key: string; depth: 0 | 1 | 2; y: number; height: number };
/** `lines` are SVG path data; they mean "contains". */
export type Drawing = { rows: MapRow[]; lines: string[]; height: number };

export type EvidenceLayout = {
  folders: MapFolder[];
  total: number;
  /** Files left behind "Show n more". */
  hidden: number;
  /** One row per node, indented. */
  tree: Drawing;
  /** A parent shares the row of its first child. */
  columns: Drawing;
};

// Found files by best rank, then files only read, then citations nothing retrieved.
const rankOf = (e: Evidence) =>
  e.hits.length ? Math.min(...e.hits.map((h) => h.rank)) : e.read ? Number.MAX_SAFE_INTEGER - 1 : Number.MAX_SAFE_INTEGER;
// Code unit order, so the picture does not depend on the reader's locale.
const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

type Ranked = Omit<MapFile, 'label'> & { rank: number };

function filesInOrder(evidence: Evidence[]): Ranked[] {
  const files = new Map<string, Ranked>();
  for (const e of evidence) {
    let file = files.get(e.path);
    if (!file) {
      file = { path: e.path, name: e.path.slice(e.path.lastIndexOf('/') + 1), items: [], rank: Number.MAX_SAFE_INTEGER };
      files.set(e.path, file);
    }
    file.items.push(e);
    file.rank = Math.min(file.rank, rankOf(e));
  }
  for (const file of files.values()) file.items.sort((a, b) => a.startLine - b.startLine || a.endLine - b.endLine);
  return [...files.values()].sort((a, b) => a.rank - b.rank || compare(a.path, b.path));
}

/** `pinned` evidence (selected, cited, in the open step) is never left behind "Show n more". */
export function layoutEvidence(evidence: Evidence[], { pinned, expanded }: { pinned: ReadonlySet<string>; expanded: boolean }): EvidenceLayout {
  const all = filesInOrder(evidence);
  const keep = new Set(expanded ? all : all.filter((f) => f.items.some((e) => pinned.has(e.id))));
  for (const file of all) if (keep.size < MAX_FILES) keep.add(file);
  const shown = all.filter((f) => keep.has(f));

  // Every file counts, so that expanding the list renames nothing.
  const names = new Map<string, string[]>();
  for (const { path, name } of all) {
    const dir = path.slice(0, path.length - name.length);
    names.set(dir, [...(names.get(dir) ?? []), name]);
  }

  const labels = new Map([...names].map(([dir, inDir]) => [dir, labelsFor(inDir)]));

  // Insertion order of the files is best rank, so it is also the order of the folders.
  const folders = new Map<string, MapFolder>();
  for (const { path, name, items } of shown) {
    const dir = path.slice(0, path.length - name.length);
    let folder = folders.get(dir);
    if (!folder) folders.set(dir, (folder = { path: dir, files: [] }));
    folder.files.push({ path, name, label: labels.get(dir)!.get(name)!, items });
  }
  const list = [...folders.values()];
  return { folders: list, total: all.length, hidden: all.length - shown.length, tree: drawTree(list), columns: drawColumns(list) };
}

function drawTree(folders: MapFolder[]): Drawing {
  const rows: MapRow[] = [];
  const lines: string[] = [];
  let y = 0;
  function row(key: string, depth: MapRow['depth']): MapRow {
    const height = depth === 2 ? SIZE.item : SIZE.label;
    const added = { key, depth, y, height };
    rows.push(added);
    y += height;
    return added;
  }
  function connect(parent: MapRow, child: MapRow) {
    const x = parent.depth * SIZE.indent + SIZE.indent / 2;
    lines.push(`M${x} ${parent.y + parent.height - 6}V${child.y + child.height / 2}H${child.depth * SIZE.indent - 2}`);
  }
  for (const folder of folders) {
    if (rows.length) y += SIZE.group;
    const top = row(folder.path, 0);
    for (const file of folder.files) {
      const middle = row(file.path, 1);
      connect(top, middle);
      for (const e of file.items) connect(middle, row(e.id, 2));
    }
  }
  return { rows, lines, height: y };
}

function drawColumns(folders: MapFolder[]): Drawing {
  const rows: MapRow[] = [];
  const lines: string[] = [];
  let y = 0;
  const row = (key: string, depth: MapRow['depth']) => rows.push({ key, depth, y, height: SIZE.item });
  // The first child continues the parent's line; the others hang from a trunk beside their column.
  function connect(depth: 0 | 1, parentY: number, first: boolean) {
    const x = SIZE.columns[depth + 1];
    const trunk = x - 8;
    const from = first ? `M${SIZE.columns[depth] + 8} ${parentY + SIZE.item / 2}H${trunk}` : `M${trunk} ${parentY + SIZE.item / 2}`;
    lines.push(`${from}V${y + SIZE.item / 2}H${x}`);
  }
  for (const folder of folders) {
    if (rows.length) y += SIZE.group;
    const folderY = y;
    row(folder.path, 0);
    folder.files.forEach((file, f) => {
      const fileY = y;
      row(file.path, 1);
      connect(0, folderY, f === 0);
      file.items.forEach((e, i) => {
        row(e.id, 2);
        connect(1, fileY, i === 0);
        y += SIZE.item;
      });
    });
  }
  return { rows, lines, height: y };
}

const TAIL = 12;
/** A whole last segment is kept when it is at most this long: what the folder column holds. */
const SEGMENT = 16;

// After a separator, or at a capital in a camel-case name.
const startsWord = (text: string, i: number) => '-_.'.includes(text[i - 1]) || /[a-z0-9][A-Z]/.test(text.slice(i - 1, i + 1));

// Where the second half starts: the first word in the tail that leaves more than an
// extension, else a word just before it that the column still holds.
function wordStart(text: string, from: number): number {
  for (let i = from; i <= text.length - 6; i++) if (startsWord(text, i)) return i;
  for (let i = from - 1; i > 0 && text.length - i <= SEGMENT; i--) if (startsWord(text, i)) return i;
  return from;
}

/**
 * Two halves of a path or name. The first may be cut short and the second never is,
 * so what gives way is the middle and the end stays readable.
 */
export function splitMiddle(text: string): [head: string, tail: string] {
  if (text.length <= TAIL + 2) return ['', text];
  const slash = text.lastIndexOf('/', text.length - 2);
  const cut = slash > 0 && text.length - slash <= SEGMENT ? slash : wordStart(text, text.length - TAIL);
  return [text.slice(0, cut), text.slice(cut)];
}

/** Names up to this long are drawn on one line. */
export const NAME_LINE = 16;
// The fewest characters of a first line that show: the column holds 16, an indented
// row on a phone with the text at twice the size about 13.
const SHOWN = 13;

/** The lines of a file name as the narrowest map shows them. */
export function drawnName(label: string): string[] {
  if (label.length <= NAME_LINE) return [label];
  const [head, tail] = splitMiddle(label);
  return [head.length > SHOWN ? `${head.slice(0, SHOWN - 1)}…` : head, tail];
}

const drawn = (label: string) => drawnName(label).join('\n');

function sharedStart(a: string, b: string): number {
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  return i;
}

// The ways to write a name that would be drawn like another, best first.
function otherLabels(name: string, alike: string[]): string[] {
  if (!alike.length) return [];
  // Against the closest one: it is the hardest to tell apart.
  const shared = Math.max(...alike.map((other) => sharedStart(name, other)));
  let word = shared;
  while (word > 0 && !startsWord(name, word)) word--;
  const near = Math.max(0, shared - 3);
  const list = [word, near].filter((cut) => cut > 1).map((cut) => `…${name.slice(cut)}`);
  // Two parts that differ: keep a little of the start as well.
  if (near > 4) list.push(`${name.slice(0, 4)}…${name.slice(near)}`);
  return list;
}

/**
 * A label for each name of one folder, such that no two are drawn alike. A name
 * moves to its next way of being written while another is drawn the same; a number,
 * which cannot repeat, is the last one.
 */
function labelsFor(names: string[]): Map<string, string> {
  const sorted = [...names].sort(compare);
  const choices = sorted.map((name, i) => {
    const alike = sorted.filter((other) => other !== name && drawn(other) === drawn(name));
    const others = otherLabels(name, alike);
    return [name, ...others, `${i + 1}) ${others[0] ?? name}`];
  });
  const at = choices.map(() => 0);
  for (let moved = true; moved; ) {
    const lines = choices.map((list, i) => drawn(list[at[i]]));
    moved = false;
    lines.forEach((line, i) => {
      if (at[i] < choices[i].length - 1 && lines.indexOf(line) !== lines.lastIndexOf(line)) {
        at[i]++;
        moved = true;
      }
    });
  }
  return new Map(sorted.map((name, i) => [name, choices[i][at[i]]]));
}

/** Why an item is on the map. The query is apart, so that only it is ever cut short. */
export function reasonFor(e: Evidence): { summary: string; query: string | null } {
  if (!e.hits.length) {
    const summary = e.read ? 'Read by the agent.' : 'The answer cites these lines, but no search or read returned them.';
    return { summary, query: null };
  }
  const best = e.hits.reduce((a, b) => (b.rank < a.rank ? b : a));
  const others = e.hits.length - 1;
  const more = others ? `, and ${others} more ${others === 1 ? 'search' : 'searches'}` : '';
  return { summary: `Rank ${best.rank}, rerank score ${best.score.toFixed(2)}${more}`, query: best.query };
}

/** How far to scroll, given how far each visible row moved: rows that stayed say not to. */
export function holdShift(shifts: number[]): number {
  return shifts.length ? shifts.reduce((a, b) => (Math.abs(b) < Math.abs(a) ? b : a)) : 0;
}

/**
 * How much blank space keeps `target` reachable as a scroll position. Without it, content
 * that gets shorter under a reader at the bottom drags their place down with it.
 */
export function scrollRoom(target: number, contentHeight: number, viewHeight: number): number {
  return target > 0 && contentHeight > viewHeight ? Math.max(0, target - (contentHeight - viewHeight)) : 0;
}

export function ordinal(n: number): string {
  const teen = n % 100 >= 11 && n % 100 <= 13;
  return `${n}${(!teen && ['th', 'st', 'nd', 'rd'][n % 10]) || 'th'}`;
}
