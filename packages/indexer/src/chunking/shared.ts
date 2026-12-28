import * as crypto from 'crypto';
import type { WalkedFile } from '../walker';

export type ChunkRecord = {
  filePath: string;
  fileType: 'code' | 'markdown' | 'config';
  language: string | null;
  symbolName: string | null;
  symbolKind: string | null;
  startLine: number;
  endLine: number;
  // 0, except when one line is too long for a chunk: its pieces share startLine and count up.
  part: number;
  content: string;
  contentHash: string;
  tokenCount: number;
};

// A symbol and the line that declares it (0-based).
export type Name = { name: string; row: number };

// A run of whole lines (0-based, inclusive) and the symbols it declares.
export type Unit = {
  start: number;
  end: number;
  names: Name[];
  kind: string;
};

const TARGET_CHUNK_SIZE = 2000;
const MAX_CHUNK_SIZE = 4000;
// symbolName goes to the model, the API and the search index.
const MAX_SYMBOL_NAME_SIZE = 500;

export function hashContent(content: string): string {
  return crypto.createHash('sha256').update(content).digest('hex').slice(0, 16);
}

export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

// Lines end at \n or \r\n, matching how consumers split chunk content on \n.
export function splitLines(source: string): string[] {
  const lines = source.split(/\r?\n/);
  if (lines[lines.length - 1] === '') lines.pop();
  return lines;
}

// Turns units, one starting at each boundary, into a partition of the whole file,
// so that no line can be lost between two declarations.
export function partition(boundaries: Unit[], lineCount: number): Unit[] {
  if (boundaries.length === 0) return [{ start: 0, end: lineCount - 1, names: [], kind: 'block' }];
  return boundaries.map((unit, i) => ({
    ...unit,
    start: i === 0 ? 0 : unit.start,
    end: i === boundaries.length - 1 ? lineCount - 1 : boundaries[i + 1].start - 1,
  }));
}

type Piece = Unit & { size: number; part?: { index: number; text: string } };

export function buildChunks(
  file: WalkedFile,
  language: string | null,
  lines: string[],
  units: Unit[],
  canMerge: (a: { size: number }, b: { size: number }) => boolean,
): ChunkRecord[] {
  const offsets = [0];
  for (const line of lines) offsets.push(offsets[offsets.length - 1] + line.length + 1);
  const sizeOf = (start: number, end: number) => offsets[end + 1] - offsets[start] - 1;

  const pieces: Piece[] = [];
  const add = (unit: Unit, start: number, end: number) => {
    while (start <= end && !lines[start].trim()) start++;
    while (end >= start && !lines[end].trim()) end--;
    if (start <= end) pieces.push({ ...unit, start, end, size: sizeOf(start, end) });
  };
  const addSlice = (unit: Unit, start: number, end: number) =>
    add({ ...unit, names: namesOn(unit, start, end) }, start, end);

  for (const unit of units) {
    if (sizeOf(unit.start, unit.end) <= MAX_CHUNK_SIZE) {
      add(unit, unit.start, unit.end);
      continue;
    }
    let start = unit.start;
    for (let i = unit.start; i <= unit.end; i++) {
      if (lines[i].length > MAX_CHUNK_SIZE) {
        addSlice(unit, start, i - 1);
        const names = namesOn(unit, i, i);
        splitLine(lines[i]).forEach((text, index) => {
          pieces.push({ ...unit, names, start: i, end: i, size: text.length, part: { index, text } });
        });
        start = i + 1;
        continue;
      }
      while (i > start && sizeOf(start, i) > TARGET_CHUNK_SIZE) {
        // Cut at the last blank line (a paragraph break) when there is one.
        let cut = i;
        while (cut > start && lines[cut].trim()) cut--;
        if (cut === start) cut = i;
        addSlice(unit, start, cut - 1);
        start = cut;
      }
    }
    addSlice(unit, start, unit.end);
  }

  const merged: Piece[] = [];
  for (const next of pieces) {
    const last = merged[merged.length - 1];
    if (last && !last.part && !next.part) {
      const size = sizeOf(last.start, next.end);
      if (size <= MAX_CHUNK_SIZE && canMerge(last, next)) {
        merged[merged.length - 1] = {
          start: last.start,
          end: next.end,
          size,
          names: [...last.names, ...next.names],
          kind: last.names.length > 0 ? last.kind : next.kind,
        };
        continue;
      }
    }
    merged.push(next);
  }

  return merged.map((piece) => {
    const content = piece.part?.text ?? lines.slice(piece.start, piece.end + 1).join('\n');
    return {
      filePath: file.relativePath,
      fileType: file.fileType,
      language,
      symbolName: joinNames(piece.names),
      symbolKind: piece.kind,
      startLine: piece.start + 1,
      endLine: piece.end + 1,
      part: piece.part?.index ?? 0,
      content,
      contentHash: hashContent(content),
      tokenCount: estimateTokens(content),
    };
  });
}

// The names declared on these lines, or else those of the declaration they continue.
function namesOn(unit: Unit, start: number, end: number): Name[] {
  const own = unit.names.filter(({ row }) => row >= start && row <= end);
  if (own.length > 0) return own;
  const row = unit.names.reduce((latest, n) => (n.row < start ? Math.max(latest, n.row) : latest), -1);
  return unit.names.filter((n) => n.row === row);
}

function joinNames(names: Name[]): string | null {
  let joined = '';
  for (const name of new Set(names.map((n) => n.name))) {
    const next = joined ? `${joined}, ${name}` : name;
    if (next.length <= MAX_SYMBOL_NAME_SIZE) joined = next;
  }
  return joined || null;
}

// Blank pieces are dropped: there is nothing in them to search.
function splitLine(line: string): string[] {
  const parts: string[] = [];
  for (let start = 0; start < line.length; ) {
    let end = Math.min(start + MAX_CHUNK_SIZE, line.length);
    // Do not cut a surrogate pair in half.
    if (end < line.length && line.charCodeAt(end - 1) >= 0xd800 && line.charCodeAt(end - 1) <= 0xdbff) end--;
    parts.push(line.slice(start, end));
    start = end;
  }
  return parts.filter((part) => part.trim());
}
