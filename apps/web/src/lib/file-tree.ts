// The repository's flat path list as a tree, and what each key does in it.

export type TreeFile = { path: string; chunks: number };

export type TreeNode = {
  /** The path for a file; with a trailing slash for a folder, so the two never collide. */
  key: string;
  name: string;
  /** Present for folders. */
  children?: TreeNode[];
};

export type TreeRow = {
  node: TreeNode;
  level: number;
  posinset: number;
  setsize: number;
  /** Undefined for a file. */
  expanded?: boolean;
  parent: string | null;
};

// One collator: `localeCompare` with options builds one per comparison.
const collator = new Intl.Collator('en', { numeric: true });

function sort(nodes: TreeNode[]) {
  nodes.sort((a, b) => Number(!a.children) - Number(!b.children) || collator.compare(a.name, b.name));
  for (const node of nodes) if (node.children) sort(node.children);
}

export function buildTree(files: TreeFile[]): TreeNode[] {
  const root: TreeNode[] = [];
  const folders = new Map<string, TreeNode[]>();
  for (const { path } of files) {
    const parts = path.split('/');
    const name = parts.pop()!;
    let siblings = root;
    let key = '';
    for (const part of parts) {
      key += `${part}/`;
      let children = folders.get(key);
      if (!children) {
        children = [];
        folders.set(key, children);
        siblings.push({ key, name: part, children });
      }
      siblings = children;
    }
    siblings.push({ key: path, name });
  }
  sort(root);
  return root;
}

export function folderKeys(nodes: TreeNode[]): string[] {
  return nodes.flatMap((n) => (n.children ? [n.key, ...folderKeys(n.children)] : []));
}

/** The keys of the folders that hold `path`, outermost first. */
export function ancestorKeys(path: string): string[] {
  const parts = path.split('/').slice(0, -1);
  return parts.map((_, i) => `${parts.slice(0, i + 1).join('/')}/`);
}

/** The rows on screen, top to bottom: the content of closed folders is not rendered. */
export function visibleRows(nodes: TreeNode[], open: ReadonlySet<string>): TreeRow[] {
  const rows: TreeRow[] = [];
  const walk = (siblings: TreeNode[], level: number, parent: string | null) => {
    siblings.forEach((node, i) => {
      const expanded = node.children ? open.has(node.key) : undefined;
      rows.push({ node, level, posinset: i + 1, setsize: siblings.length, expanded, parent });
      if (expanded) walk(node.children!, level + 1, node.key);
    });
  };
  walk(nodes, 1, null);
  return rows;
}

/** Matches the file name, or the whole path when the query names a folder. */
export function filterFiles<T extends TreeFile>(files: T[], query: string): T[] {
  const wanted = query.trim().toLowerCase();
  if (!wanted) return files;
  const inPath = wanted.includes('/');
  return files.filter(({ path }) => (inPath ? path : path.slice(path.lastIndexOf('/') + 1)).toLowerCase().includes(wanted));
}

export type TreeAction = { type: 'focus' | 'toggle' | 'open'; key: string } | null;

/** The WAI-ARIA tree keys, for the row that has focus. Null leaves the key to the browser. */
export function treeKey(rows: TreeRow[], index: number, key: string): TreeAction {
  const row = rows[index];
  if (!row) return null;
  const focus = (i: number): TreeAction => ({ type: 'focus', key: rows[Math.max(0, Math.min(i, rows.length - 1))].node.key });
  const toggle: TreeAction = { type: 'toggle', key: row.node.key };
  switch (key) {
    case 'ArrowDown': return focus(index + 1);
    case 'ArrowUp': return focus(index - 1);
    case 'Home': return focus(0);
    case 'End': return focus(rows.length - 1);
    case 'ArrowRight':
      if (row.expanded === undefined) return null;
      return row.expanded ? focus(index + 1) : toggle;
    case 'ArrowLeft':
      if (row.expanded) return toggle;
      return row.parent ? { type: 'focus', key: row.parent } : null;
    case 'Enter':
    case ' ':
      return row.expanded === undefined ? { type: 'open', key: row.node.key } : toggle;
  }
  if (key.length !== 1) return null;
  const letter = key.toLowerCase();
  for (let step = 1; step <= rows.length; step++) {
    const i = (index + step) % rows.length;
    if (rows[i].node.name.toLowerCase().startsWith(letter)) return focus(i);
  }
  return null;
}
