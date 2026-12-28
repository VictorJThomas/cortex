// Brackets count only as a closed group (`[id]`, `[[...slug]]`, `(auth)`), so the
// parentheses or brackets around a citation stay outside it.
const SEGMENT = String.raw`(?:[\w.@-]|\[{1,2}[\w.-]+\]{1,2}|\([\w.-]+\))`;
// The first alternative consumes URLs, so `host.com:443` is not read as a file and line.
// The lookbehinds keep a match from starting inside a token: retrying from every
// position of a long one takes quadratic time.
const CITATION_RE = new RegExp(
  String.raw`(?<![a-z0-9+.-])[a-z][a-z0-9+.-]*://[^\s<>"'\x60]+|(?<![\w.@/\])-])(?!(?<=\[)\[)((?:${SEGMENT}|/)*${SEGMENT}\.[a-zA-Z]{1,5}):(\d+)(?:[-–](\d+))?`,
  'gi',
);

export type ParsedCitation = {
  /** As written in the input. */
  text: string;
  index: number;
  /** With forward slashes and no leading `./`. */
  path: string;
  startLine: number;
  endLine?: number;
};

export const normalizePath = (path: string) => path.replaceAll('\\', '/');

/** Finds every `path/file.ext:line[-line]` in a piece of text. */
export function parseCitations(text: string): ParsedCitation[] {
  // Same length as `text`, so match positions apply to both.
  return Array.from(normalizePath(text).matchAll(CITATION_RE))
    .filter((m) => m[1])
    .map((m) => ({
      text: text.slice(m.index, m.index + m[0].length),
      index: m.index,
      path: m[1].replace(/^\.\//, ''),
      startLine: Number(m[2]),
      endLine: m[3] ? Number(m[3]) : undefined,
    }));
}
