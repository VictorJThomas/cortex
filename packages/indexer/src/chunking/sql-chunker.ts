// SQL has no grammar here, so statements are found by reading quotes and comments: a chunk
// must not end inside a function body.
import type { Unit } from './shared';

// $$ or $tag$. A tag does not start with a digit, so that $1 is a parameter.
const DOLLAR_QUOTE = /\$(?:[A-Za-z_\u0080-\uffff][\w\u0080-\uffff]*)?\$/y;
const IDENTIFIER_CHAR = /[\w$\u0080-\uffff]/;

/**
 * One unit per statement, starting at the comments above it. A comment behind a `;` stays with
 * that statement, and statements sharing a line form one unit. Linear: nothing is read twice.
 */
export function sqlUnits(lines: string[]): Unit[] {
  const source = lines.join('\n');
  const units: Unit[] = [];
  let row = 0;
  // The line of the last `;`, and whether the next statement has yet to begin.
  let endRow = -1;
  let awaiting = true;

  // The end of what `closer` closes, or of the file when it is not closed.
  const after = (closer: string, from: number) => {
    const at = source.indexOf(closer, from);
    return at === -1 ? source.length : at + closer.length;
  };

  for (let i = 0; i < source.length; ) {
    const char = source[i];
    if (char === '\n') {
      row++;
      i++;
      continue;
    }
    if (/\s/.test(char)) {
      i++;
      continue;
    }

    const lineComment = source.startsWith('--', i);
    const blockComment = source.startsWith('/*', i);
    if (awaiting && row > endRow) {
      units.push({ start: row, end: row, names: [], kind: 'block' });
      awaiting = false;
    } else if (!lineComment && !blockComment) {
      awaiting = false;
    }

    let next = i + 1;
    if (lineComment) {
      const at = source.indexOf('\n', i);
      next = at === -1 ? source.length : at;
    } else if (blockComment) {
      // Block comments nest.
      let depth = 1;
      for (next = i + 2; next < source.length && depth > 0; next++) {
        if (source.startsWith('*/', next)) depth--;
        else if (source.startsWith('/*', next)) depth++;
        else continue;
        next++;
      }
    } else if (char === "'" && /[eE]/.test(source[i - 1] ?? '') && !IDENTIFIER_CHAR.test(source[i - 2] ?? '')) {
      // E'…' escapes with a backslash.
      while (next < source.length && source[next] !== "'") next += source[next] === '\\' ? 2 : 1;
      next++;
    } else if (char === "'" || char === '"' || char === '`') {
      // A doubled quote reads as two strings side by side, which ends in the same place.
      next = after(char, i + 1);
    } else if (char === '$' && !IDENTIFIER_CHAR.test(source[i - 1] ?? '')) {
      DOLLAR_QUOTE.lastIndex = i;
      const tag = DOLLAR_QUOTE.exec(source)?.[0];
      if (tag) next = after(tag, i + tag.length);
    } else if (char === ';') {
      endRow = row;
      awaiting = true;
    }

    for (; i < Math.min(next, source.length); i++) if (source[i] === '\n') row++;
  }

  return units;
}
