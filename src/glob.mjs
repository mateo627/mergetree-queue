// Path globs for the landing attestor, matched by NFA simulation in
// O(path length x pattern length) time. No regular expressions are built
// from user input, so there is no backtracking blow-up.
//
// Syntax, always anchored to the repository root:
//   *     any run of characters except "/"
//   ?     one character except "/"
//   **    as a whole segment: any number of directories ("a/**/b", "**/x.md")
//         or, as the last segment, everything below ("docs/**")
// Anything else is literal. "[", "]", "{", "}", "\" and a leading "!" are
// refused rather than given a meaning, as are empty, "." and ".." segments.

export class GlobError extends Error {
  constructor(pattern, why) {
    super(`invalid glob ${JSON.stringify(pattern)}: ${why}`);
    this.name = 'GlobError';
    this.code = 'INVALID_GLOB';
  }
}

const LIT = 0;
const ANY1 = 1;
const STAR = 2;
const DSTAR = 3;
// "**/" is the optional group (any chars ending in "/"): an entry node that
// may skip the group, and a loop node that can only leave by consuming "/".
const DIRS_ENTRY = 4;
const DIRS_LOOP = 5;

export function compileGlob(pattern) {
  if (typeof pattern !== 'string' || pattern.length === 0) throw new GlobError(String(pattern), 'empty');
  if (pattern.length > 4096) throw new GlobError(pattern.slice(0, 40), 'longer than 4096 characters');
  if (/[[\]{}\\\0]/.test(pattern)) throw new GlobError(pattern, 'character classes, braces, backslashes and NUL are not supported');
  if (pattern.startsWith('!')) throw new GlobError(pattern, 'negation is not supported');
  if (pattern.startsWith('/')) throw new GlobError(pattern, 'patterns are already anchored to the repository root; drop the leading /');
  const segs = pattern.split('/');
  const toks = [];
  segs.forEach((seg, idx) => {
    const last = idx === segs.length - 1;
    if (seg === '' || seg === '.' || seg === '..') throw new GlobError(pattern, `segment ${JSON.stringify(seg)} is not allowed`);
    if (seg === '**') {
      if (last) toks.push({ t: DSTAR });
      else toks.push({ t: DIRS_ENTRY }, { t: DIRS_LOOP });
      return;
    }
    if (seg.includes('**')) throw new GlobError(pattern, '** must be a whole path segment');
    for (const ch of seg) {
      if (ch === '*') toks.push({ t: STAR });
      else if (ch === '?') toks.push({ t: ANY1 });
      else toks.push({ t: LIT, c: ch });
    }
    if (!last) toks.push({ t: LIT, c: '/' });
  });
  return { pattern, toks };
}

function closure(toks, set) {
  for (let j = 0; j < toks.length; j++) {
    if (!set[j]) continue;
    const t = toks[j].t;
    if (t === STAR || t === DSTAR) set[j + 1] = 1;
    else if (t === DIRS_ENTRY) {
      set[j + 1] = 1;
      set[j + 2] = 1;
    }
  }
  return set;
}

export function globMatch(compiled, path) {
  const { toks } = compiled;
  const m = toks.length;
  const start = new Uint8Array(m + 1);
  start[0] = 1;
  let cur = closure(toks, start);
  for (const c of path) {
    const next = new Uint8Array(m + 1);
    let any = false;
    for (let j = 0; j < m; j++) {
      if (!cur[j]) continue;
      const tk = toks[j];
      switch (tk.t) {
        case LIT:
          if (c === tk.c) next[j + 1] = 1;
          break;
        case ANY1:
          if (c !== '/') next[j + 1] = 1;
          break;
        case STAR:
          if (c !== '/') next[j] = 1;
          break;
        case DSTAR:
          next[j] = 1;
          break;
        case DIRS_ENTRY:
          break;
        case DIRS_LOOP:
          next[j] = 1;
          if (c === '/') next[j + 1] = 1;
          break;
        default:
          throw new Error('unreachable');
      }
    }
    for (let j = 0; j <= m; j++) if (next[j]) any = true;
    if (!any) return false;
    cur = closure(toks, next);
  }
  return cur[m] === 1;
}

/** Return the first pattern in `compiledList` that matches `path`, or null. */
export function firstMatch(compiledList, path) {
  for (const g of compiledList) if (globMatch(g, path)) return g.pattern;
  return null;
}
