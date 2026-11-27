// diff-speed v3: a fast drop-in for makefun-diff 1.0.0.
//
// Same answer as the reference, computed faster:
//  * each line is interned once to a small integer, so the search compares
//    integers instead of re-scanning strings;
//  * the common prefix, then the common suffix, are trimmed before the search
//    (as the reference trims them) and restored when the patch is written;
//  * Myers's greedy search runs on flat Int32Array state with the reference's
//    own tie-break -- a deletion wins when both moves reach the same point --
//    its own edge guards, and a snake that follows every run of equal lines;
//    the search keeps one integer per (depth, diagonal) state in a single
//    triangular table, and the script is rebuilt by walking that table back;
//  * before the search, a greedy pass with a confirmed lookahead builds a
//    valid (not necessarily minimal) edit script, whose cost bounds the true
//    edit distance from above; the search then only visits diagonals that
//    can still lie on a path of that cost, which cuts the searched diamond
//    to about a third, and retries without the bound if it ever falls short;
//  * the patch writer mirrors the reference: 3 kept lines of context, runs at
//    most 6 kept lines apart in one hunk, deletions before insertions, and a
//    "%" line after a line with no newline.
//
// Deterministic: no clock, no randomness, no state kept between cases.

const KEEP = 0;
const DELETE = 1;
const INSERT = 2;

/** Split a text into its lines (each keeping its "\n", the last one without
 *  it when the text does not end in one) and intern each line to an integer
 *  id shared by both texts, so equal lines share an id. */
function internLines(text, table) {
  const parts = text.split('\n');
  const last = parts.length - 1;
  const n = parts[last] === '' ? last : parts.length;
  const ids = new Int32Array(n);
  const lines = new Array(n);
  for (let i = 0; i < n; i++) {
    const line = i < last ? parts[i] + '\n' : parts[i];
    lines[i] = line;
    let id = table.get(line);
    if (id === undefined) {
      id = table.size;
      table.set(line, id);
    }
    ids[i] = id;
  }
  return { ids, lines };
}

/** The cost of a valid (not necessarily minimal) edit script of A into B, so
 *  an upper bound on the true edit distance. A greedy walk: keep equal lines,
 *  and on a mismatch re-sync by deleting or inserting up to the nearer of the
 *  next lines that match, where a re-sync only counts when the lines after it
 *  match too, so repeated lines do not throw the walk off. Any script's cost
 *  bounds the distance from above, however the walk chooses. */
function greedyDub(A, B) {
  const n = A.length;
  const m = B.length;
  const L = 64;
  const C = 1;
  // Whether the lines at (p, q) re-sync the walk: they match, and the next
  // C lines match too, or the texts end together just past them.
  const resync = (p, q) => {
    if (A[p] !== B[q]) return false;
    for (let c = 1; c <= C; c++) {
      if (p + c >= n || q + c >= m) return c === 1 ? true : (p + c >= n && q + c >= m);
      if (A[p + c] !== B[q + c]) return false;
    }
    return true;
  };
  let i = 0;
  let j = 0;
  let cost = 0;
  while (i < n && j < m) {
    if (A[i] === B[j]) {
      i++;
      j++;
      continue;
    }
    let a = 0;
    let b = 0;
    for (let t = 1; t <= L && i + t < n; t++) {
      if (resync(i + t, j)) {
        a = t;
        break;
      }
    }
    for (let t = 1; t <= L && j + t < m; t++) {
      if (resync(i, j + t)) {
        b = t;
        break;
      }
    }
    if (a === 0 && b === 0) {
      i++;
      cost++;
    } else if (b === 0 || (a !== 0 && a <= b)) {
      i += a;
      cost += a;
    } else {
      j += b;
      cost += b;
    }
  }
  return cost + (n - i) + (m - j);
}

/** The forward half of the search: the first depth that reaches both ends,
 *  with the table it built, or null when no path within the bound exists.
 *  dub is an upper bound on the edit distance (null for no bound): at depth
 *  d only diagonals k with d + |kF - k| <= dub are visited, where kF = n - m
 *  is the diagonal the path must end on. A state on a minimal path of length
 *  D <= dub satisfies d + |kF - k| <= D <= dub, so the bound keeps every
 *  state of the true path and the search finds the same first path; a state
 *  outside it cannot lie on a minimal path. */
function forwardSearch(A, B, dub) {
  const n = A.length;
  const m = B.length;
  const kF = n - m;
  let cap = 256;
  let hist = new Int32Array(cap * cap);

  // Depth 0: the snake from the start along diagonal 0.
  let x = 0;
  let y = 0;
  while (x < n && y < m && A[x] === B[y]) {
    x++;
    y++;
  }
  hist[0] = x + 1;
  if (x === n && y === m) return { D: 0, kEnd: 0, hist };
  for (let d = 1; ; d++) {
    if (dub !== null && d > dub) return null;
    if (d >= cap) {
      let next = cap;
      while (d >= next) next *= 4;
      const grown = new Int32Array(next * next);
      grown.set(hist.subarray(0, cap * cap));
      hist = grown;
      cap = next;
    }
    // The diagonals visited at this depth: the band around kF, cut to the
    // diagonals the depth can reach, at the depth's parity.
    let kLo = -d;
    let kHi = d;
    if (dub !== null) {
      const span = dub - d;
      kLo = kF - span;
      if (kLo < -d) kLo = -d;
      kHi = kF + span;
      if (kHi > d) kHi = d;
      if (((kLo - d) & 1) !== 0) kLo++;
      if (((kHi - d) & 1) !== 0) kHi--;
      if (kLo > kHi) return null;
    }
    const base = d * d;
    const basePrev = (d - 1) * (d - 1);
    let iIns = basePrev + kLo + d;
    let iW = base + kLo + d;
    // uDel for the first diagonal is the depth-(d-1) value of diagonal
    // kLo - 1, read from the table; later diagonals carry it over from the
    // previous step, where it was read as that step's uIns.
    let uCarried = kLo >= -d + 2 ? hist[basePrev + kLo + d - 2] : 0;
    // Two diagonals per pass: the loop control (k, the two table indices)
    // is half the work it would be one diagonal at a time, and the two
    // steps chain through uCarried exactly as the single steps would.
    for (let k = kLo; k <= kHi; k += 4) {
      let uDel = uCarried;
      let uIns = k < d ? hist[iIns] : 0;
      uCarried = uIns;
      let canDel = uDel !== 0 && uDel - 1 < n;
      let canIns = uIns !== 0 && uIns - k - 2 < m;
      if (canDel || canIns) {
        let xx;
        if (canDel && (!canIns || uDel >= uIns - 1)) xx = uDel;
        else xx = uIns - 1;
        let yy = xx - k;
        while (xx < n && yy < m && A[xx] === B[yy]) {
          xx++;
          yy++;
        }
        hist[iW] = xx + 1;
        if (xx === n && yy === m) return { D: d, kEnd: k, hist };
      }
      iIns += 2;
      iW += 2;
      if (k + 2 > kHi) break;
      uDel = uCarried;
      uIns = k + 2 < d ? hist[iIns] : 0;
      uCarried = uIns;
      canDel = uDel !== 0 && uDel - 1 < n;
      canIns = uIns !== 0 && uIns - (k + 2) - 2 < m;
      if (canDel || canIns) {
        let xx;
        if (canDel && (!canIns || uDel >= uIns - 1)) xx = uDel;
        else xx = uIns - 1;
        let yy = xx - (k + 2);
        while (xx < n && yy < m && A[xx] === B[yy]) {
          xx++;
          yy++;
        }
        hist[iW] = xx + 1;
        if (xx === n && yy === m) return { D: d, kEnd: k + 2, hist };
      }
      iIns += 2;
      iW += 2;
    }
  }
}

/** The edit runs of A into B, in order: { kind, count } with kind
 *  KEEP/DELETE/INSERT. The reference's greedy Myers search, with its own
 *  tie-break and edge guards, run on interned line ids.
 *
 *  The search keeps, for every depth d and diagonal k, the furthest point a
 *  path of d edits reaches on k, stored as X + 1 (X old lines consumed, 0
 *  when no path of d edits reaches k) in one triangular table: row d starts
 *  at d*d and holds diagonals -d..d. The script is rebuilt by walking the
 *  table back from the first depth that reaches both ends. */
function middleRuns(A, B) {
  const n = A.length;
  const m = B.length;
  if (n === 0) return m === 0 ? [] : [{ kind: INSERT, count: m }];
  if (m === 0) return [{ kind: DELETE, count: n }];

  // The bound first; if it somehow falls short, the search runs again
  // without it, so the answer is the reference's either way.
  const dub = greedyDub(A, B);
  let found = forwardSearch(A, B, dub);
  if (found === null) found = forwardSearch(A, B, null);
  const { D, kEnd, hist } = found;

  // Walk the table back from (D, kEnd) to (0, 0), collecting runs in reverse.
  const rev = [];
  let d = D;
  let k = kEnd;
  let xx = n;
  while (d > 0) {
    const basePrev = (d - 1) * (d - 1);
    const uDel = k - 1 >= -(d - 1) ? hist[basePrev + k + d - 2] : 0;
    const uIns = k + 1 <= d - 1 ? hist[basePrev + k + d] : 0;
    const canDel = uDel !== 0 && uDel - 1 < n;
    const canIns = uIns !== 0 && uIns - k - 2 < m;
    let xS;
    if (canDel && (!canIns || uDel >= uIns - 1)) {
      // One deletion, then the snake: the pre-snake point is (uDel, uDel - k).
      xS = uDel;
      if (xx > xS) rev.push({ kind: KEEP, count: xx - xS });
      rev.push({ kind: DELETE, count: 1 });
      xx = uDel - 1;
      k -= 1;
    } else {
      // One insertion, then the snake: the pre-snake point is (uIns - 1, uIns - 1 - k).
      xS = uIns - 1;
      if (xx > xS) rev.push({ kind: KEEP, count: xx - xS });
      rev.push({ kind: INSERT, count: 1 });
      xx = uIns - 1;
      k += 1;
    }
    d -= 1;
  }
  if (xx > 0) rev.push({ kind: KEEP, count: xx });

  const runs = [];
  for (let i = rev.length - 1; i >= 0; i--) {
    const r = rev[i];
    const last = runs[runs.length - 1];
    if (last !== undefined && last.kind === r.kind) last.count += r.count;
    else runs.push({ kind: r.kind, count: r.count });
  }
  return runs;
}

/** A line as the patch writes it: its op, the line, a newline, and "%" on a
 *  line of its own when it had none. */
function written(op, line) {
  return line.endsWith('\n') ? op + line : op + line + '\n%\n';
}

/** The patch of the two texts' lines under the given edit runs. */
function formatPatch(a, b, runs) {
  const n = a.length;
  const m = b.length;
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (const r of runs) {
    if (r.kind === KEEP) {
      o += r.count;
      p += r.count;
      continue;
    }
    let c = changes[changes.length - 1];
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (r.kind === DELETE) {
      c.dels += r.count;
      o += r.count;
      deleted += r.count;
    } else {
      c.ins += r.count;
      p += r.count;
      inserted += r.count;
    }
  }
  const hunks = [];
  for (const c of changes) {
    const h = hunks[hunks.length - 1];
    const prev = h !== undefined ? h[h.length - 1] : undefined;
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 2 * 3) h.push(c);
    else hunks.push([c]);
  }
  const out = [`makefun-diff/1 old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (const h of hunks) {
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = Math.max(0, first.o - 3);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(3, n - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (const c of h) {
      for (; at < c.o; at++) out.push(written('=', a[at]));
      for (let i = 0; i < c.dels; i++) out.push(written('-', a[c.o + i]));
      for (let i = 0; i < c.ins; i++) out.push(written('+', b[c.p + i]));
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) out.push(written('=', a[at]));
  }
  return out.join('');
}

/** makefun-diff 1.0.0's answer for one case's input. */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  const table = new Map();
  const a = internLines(input.old, table);
  const b = internLines(input.new, table);
  const n = a.ids.length;
  const m = b.ids.length;
  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  while (prefix < n && prefix < m && a.ids[prefix] === b.ids[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && a.ids[n - 1 - suffix] === b.ids[m - 1 - suffix]) suffix++;
  const mid = middleRuns(a.ids.subarray(prefix, n - suffix), b.ids.subarray(prefix, m - suffix));
  const runs = [];
  const pushRun = (kind, count) => {
    if (count <= 0) return;
    const last = runs[runs.length - 1];
    if (last !== undefined && last.kind === kind) last.count += count;
    else runs.push({ kind, count });
  };
  pushRun(KEEP, prefix);
  for (const r of mid) pushRun(r.kind, r.count);
  pushRun(KEEP, suffix);
  return formatPatch(a.lines, b.lines, runs);
}
