// `**`, `*` and `?` only. node:path matchesGlob is still experimental on some Node 22
// releases and skips dot files under `**`, which include and exclude must reach.
// A glob that names a folder also matches everything inside it, as git pathspecs do.
//
// Not a regular expression: one with several wildcards backtracks for ever on a path that
// does not match. This takes at most pattern length x path length steps.

// How a regular expression with the `i` flag compares two characters.
export function foldCase(c: string): string {
  const u = c.toUpperCase();
  return u.length !== 1 || (c.charCodeAt(0) >= 128 && u.charCodeAt(0) < 128) ? c : u;
}

export function globMatcher(glob: string, { ignoreCase = false } = {}): (file: string) => boolean {
  const fold = ignoreCase ? foldCase : (c: string) => c;
  const tokens = (glob.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/$/, '').match(/\*\*\/|\*\*|[\s\S]/g) ?? [])
    .map(fold);
  const end = tokens.length;
  // A state is a place in the pattern. A wildcard may also match nothing.
  const skipEmpty = (at: Uint8Array) => {
    for (let j = 0; j < end; j++) if (at[j] && tokens[j].includes('*')) at[j + 1] = 1;
  };

  return (file) => {
    let at = new Uint8Array(end + 1);
    let next = new Uint8Array(end + 1);
    // Inside a `**/`, which may only be left after a slash.
    const inside = new Uint8Array(end);
    at[0] = 1;
    skipEmpty(at);
    for (let i = 0; ; i++) {
      if (at[end] && (i === file.length || file[i] === '/')) return true;
      if (i === file.length) return false;
      const c = fold(file[i]);
      next.fill(0);
      for (let j = 0; j < end; j++) {
        const token = tokens[j];
        if (token === '**/') {
          if (at[j]) inside[j] = 1;
          if (inside[j] && c === '/') next[j + 1] = 1;
        } else if (!at[j]) {
          continue;
        } else if (token === '**') {
          next[j] = 1;
        } else if (token === '*') {
          if (c !== '/') next[j] = 1;
        } else if (token === '?' ? c !== '/' : token === c) {
          next[j + 1] = 1;
        }
      }
      skipEmpty(next);
      [at, next] = [next, at];
    }
  };
}
