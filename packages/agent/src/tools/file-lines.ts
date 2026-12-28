import { db, chunks, documents, eq, and, sql, assertScope, type Scope } from '@cortex/db';

export type IndexedFile = {
  // Line number to text. Lines that were not indexed are absent, so numbers never shift.
  lines: Map<number, string>;
  // The file's line count when exact, otherwise the last indexed line.
  totalLines: number;
  // True when the lines are the whole file as stored in `documents`.
  exact: boolean;
};

/**
 * A file as indexed, or null when the scope has no such source or path. The path is only
 * looked up in the database. A source that has not been synced into `documents` is
 * rebuilt from its chunks, which is close to the file but not a copy of it.
 */
export async function readIndexedFile(scope: Scope, repositoryId: string, filePath: string): Promise<IndexedFile | null> {
  assertScope(scope);
  if (!scope.sourceIds.includes(repositoryId)) return null;
  const path = filePath.replace(/\\/g, '/');

  const [document] = await db
    .select({ content: documents.content })
    .from(documents)
    .where(and(eq(documents.repositoryId, repositoryId), eq(documents.path, path)))
    .limit(1);
  if (document) {
    // Documents keep the file's own line endings.
    const text = document.content.split(/\r?\n/);
    // A trailing newline ends the last line rather than starting another.
    if (text.at(-1) === '') text.pop();
    return { lines: new Map(text.map((line, i) => [i + 1, line])), totalLines: text.length, exact: true };
  }

  const fileChunks = await db
    .select({ startLine: chunks.startLine, part: chunks.part, content: chunks.content })
    .from(chunks)
    .where(and(
      eq(chunks.repositoryId, repositoryId),
      // Older rows may be stored with backslashes.
      sql`replace(${chunks.filePath}, chr(92), '/') = ${path}`,
    ))
    .orderBy(chunks.startLine, chunks.part);

  if (fileChunks.length === 0) return null;

  const lines = new Map<number, string>();
  let totalLines = 0;
  for (const c of fileChunks) {
    // Parts 1 and up continue the line that part 0 started.
    if (c.part > 0) {
      lines.set(c.startLine, (lines.get(c.startLine) ?? '') + c.content);
      totalLines = Math.max(totalLines, c.startLine);
      continue;
    }
    // Chunks may overlap at boundaries — dedup by line number.
    const text = c.content.split('\n');
    for (let i = 0; i < text.length; i++) {
      const n = c.startLine + i;
      if (!lines.has(n)) lines.set(n, text[i]);
    }
    totalLines = Math.max(totalLines, c.startLine + text.length - 1);
  }
  return { lines, totalLines, exact: false };
}

/**
 * Every indexed path, with forward slashes, and how many chunks it has. A union of
 * `documents` and `chunks`: files without chunks are listed, and a source that is
 * only partly synced keeps the files that so far only have chunks.
 */
export async function listIndexedFiles(scope: Scope, repositoryId: string): Promise<{ path: string; chunks: number }[]> {
  assertScope(scope);
  if (!scope.sourceIds.includes(repositoryId)) return [];
  const rows = await db.execute<{ path: string; chunks: number }>(sql`
    select path, sum(n)::int as chunks from (
      select ${documents.path} as path, 0 as n from ${documents}
        where ${eq(documents.repositoryId, repositoryId)}
      union all
      select replace(${chunks.filePath}, chr(92), '/'), 1 from ${chunks}
        where ${eq(chunks.repositoryId, repositoryId)}
    ) files
    group by path
    order by path
  `);
  return [...rows];
}
