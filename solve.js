// diff-speed v5 — a from-scratch Myers line diff, byte-identical to makefun-diff 1.0.0.
//
// Design (the v2 shape that scored best in dev): greedy Myers O(ND) over the lines
// left after common prefix/suffix trimming, deletion tie-break (when a deletion and
// an insertion reach the same x, the deletion wins), no diagonal pruning, every snake
// followed to its end. History is ONE flat Int32Array: depth d's V-row lives at
// offset d*d and holds the 2d+1 diagonals k in [-d, d] at d*d + k + d. Backtracking
// replays the forward choice at each depth from V[d-1] with the same tie-break,
// takes the move's endpoint, and counts the snake as the diagonal distance from that
// endpoint to V[d][k] — never a walk back along the line, which would overshoot the
// snake's start when the line before the snake also matches. Ops are flat triples
// [kind, count, xStart] (kind 0 keep, 1 delete, 2 insert), collected in reverse and
// walked forward to build the patch: change runs merge when the gap is at most 6
// kept lines, 3 lines of context, deletions before insertions, "%" after a line with
// no trailing newline.

const KEEP = 0;
const DEL = 1;
const INS = 2;
const CONTEXT = 3;

/** A text's lines: cut after every '\n'; a last line without '\n' is a line too. */
function tokenize(text) {
  const lines = [];
  let start = 0;
  for (;;) {
    const nl = text.indexOf('\n', start);
    if (nl === -1) break;
    lines.push(text.slice(start, nl + 1));
    start = nl + 1;
  }
  if (start < text.length) lines.push(text.slice(start));
  return lines;
}

/**
 * Greedy Myers search on a[0..n) into b[0..m).
 * Returns { v, d, k }: the flat V history, the edit distance, the final diagonal.
 * v[d*d + k + d] is the furthest old-lines-consumed x on diagonal k after d edits
 * (and the snake that follows it); -1 where no path of d edits reaches that diagonal.
 */
function myers(a, b, n, m) {
  // Room for depths up to 4095 without regrowing ((4095 + 1) * (4095 + 1) entries);
  // the buffer is only touched where rows are written, so the reservation is cheap.
  let cap = 1 << 24;
  let v = new Int32Array(cap);
  // d = 0: the snake from (0, 0).
  let x = 0;
  let y = 0;
  while (x < n && y < m && a[x] === b[y]) { x++; y++; }
  v[0] = x;
  if (x === n && y === m) return { v, d: 0, k: 0 };
  for (let d = 1; ; d++) {
    const need = (d + 1) * (d + 1);
    if (need > cap) {
      let next = cap;
      while (next < need) next *= 2;
      const grown = new Int32Array(next);
      grown.set(v);
      v = grown;
      cap = next;
    }
    const base = d * d;
    const bp = base - 2 * d + 1; // (d - 1) * (d - 1)
    // Running indices into the previous row: diagonal k - 1 at iDel, k + 1 at iIns.
    let iDel = bp - 2;
    let iIns = bp;
    let idx = base;
    for (let k = -d; k <= d; k += 2, iDel += 2, iIns += 2, idx += 2) {
      if (k === -d) {
        // Insertion only, from diagonal k + 1 of the previous row.
        const xi = v[iIns];
        if (xi < 0 || xi - k > m) { v[idx] = -1; continue; }
        x = xi;
      } else if (k === d) {
        // Deletion only, from diagonal k - 1 of the previous row.
        const xd = v[iDel];
        if (xd < 0 || xd >= n) { v[idx] = -1; continue; }
        x = xd + 1;
      } else {
        const xd = v[iDel];
        const xi = v[iIns];
        const canDel = xd >= 0 && xd < n;
        const canIns = xi >= 0 && xi - k <= m;
        if (!canDel && !canIns) { v[idx] = -1; continue; }
        // Deletion wins ties (xd + 1 >= xi).
        x = canDel && (!canIns || xd + 1 >= xi) ? xd + 1 : xi;
      }
      y = x - k;
      while (x < n && y < m && a[x] === b[y]) { x++; y++; }
      v[idx] = x;
      if (x === n && y === m) return { v, d, k };
    }
  }
}

/**
 * The edit script as flat triples [kind, count, xStart], in reverse order.
 * The forward choice at each depth is replayed from V[d-1] with the same
 * tie-break; the snake length is the diagonal distance from the move's endpoint
 * to V[d][k].
 */
function backtrack(n, m, v, D, kFinal) {
  const ops = [];
  let k = kFinal;
  let xEnd = v[D * D + k + D];
  for (let d = D; d >= 1; d--) {
    const bp = (d - 1) * (d - 1);
    let isDel;
    let xp;
    if (k === -d) {
      isDel = false;
      xp = v[bp + k + d];
    } else if (k === d) {
      isDel = true;
      xp = v[bp + k + d - 2];
    } else {
      const xd = v[bp + k + d - 2];
      const xi = v[bp + k + d];
      const canDel = xd >= 0 && xd < n;
      const canIns = xi >= 0 && xi - k <= m;
      isDel = canDel && (!canIns || xd + 1 >= xi);
      xp = isDel ? xd : xi;
    }
    const xMove = isDel ? xp + 1 : xp;
    const keeps = xEnd - xMove;
    if (keeps > 0) ops.push(KEEP, keeps, xMove);
    ops.push(isDel ? DEL : INS, 1, xp);
    xEnd = xp;
    k = isDel ? k - 1 : k + 1;
  }
  const keeps0 = v[0];
  if (keeps0 > 0) ops.push(KEEP, keeps0, 0);
  return ops;
}

/** A line as the patch writes it: op + line, plus '%' on its own line when no '\n'. */
function written(op, line) {
  return line.charCodeAt(line.length - 1) === 10 ? op + line : op + line + '\n%\n';
}

/**
 * The patch for the full texts a[0..n), b[0..m) from the middle region's ops
 * (flat triples, reverse order), with `prefix` lines already kept before them.
 */
function buildPatch(a, b, n, m, prefix, ops) {
  const changes = [];
  let o = prefix;
  let p = prefix;
  let deleted = 0;
  let inserted = 0;
  for (let i = ops.length - 3; i >= 0; i -= 3) {
    const kind = ops[i];
    const count = ops[i + 1];
    if (kind === KEEP) { o += count; p += count; continue; }
    let c = changes.length === 0 ? undefined : changes[changes.length - 1];
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (kind === DEL) { c.dels += count; o += count; deleted += count; }
    else { c.ins += count; p += count; inserted += count; }
  }
  const hunks = [];
  for (let ci = 0; ci < changes.length; ci++) {
    const c = changes[ci];
    const h = hunks.length === 0 ? undefined : hunks[hunks.length - 1];
    const prev = h === undefined ? undefined : h[h.length - 1];
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 2 * CONTEXT) h.push(c);
    else hunks.push([c]);
  }
  const out = [`makefun-diff/1 old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (let hi = 0; hi < hunks.length; hi++) {
    const h = hunks[hi];
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = first.o - CONTEXT > 0 ? first.o - CONTEXT : 0;
    const newStart = first.p - (first.o - oldStart);
    const after = n - (last.o + last.dels) < CONTEXT ? n - (last.o + last.dels) : CONTEXT;
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (let ci = 0; ci < h.length; ci++) {
      const c = h[ci];
      for (; at < c.o; at++) out.push(written('=', a[at]));
      for (let i = 0; i < c.dels; i++) out.push(written('-', a[c.o + i]));
      for (let i = 0; i < c.ins; i++) out.push(written('+', b[c.p + i]));
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) out.push(written('=', a[at]));
  }
  return out.join('');
}

/** makefun-diff 1.0.0's answer for one case's input: { old, new }, two strings. */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  const a = tokenize(input.old);
  const b = tokenize(input.new);
  const n = a.length;
  const m = b.length;
  let prefix = 0;
  while (prefix < n && prefix < m && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && a[n - 1 - suffix] === b[m - 1 - suffix]) suffix++;
  const na = n - prefix - suffix;
  const ma = m - prefix - suffix;
  const mid = myers(a.slice(prefix, n - suffix), b.slice(prefix, m - suffix), na, ma);
  const ops = backtrack(na, ma, mid.v, mid.d, mid.k);
  return buildPatch(a, b, n, m, prefix, ops);
}
