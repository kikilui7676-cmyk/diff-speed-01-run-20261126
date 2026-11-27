// A faster drop-in for makefun-diff 1.0.0.
//
// run(input) returns makefun-diff's own patch of { old, new } as one string, byte for byte.
// The rule, restated from the competition: a text is cut after every '\n' (a '\r' is part of
// its line) and a last line with no '\n' is a line too; two lines are equal only when they are
// the same code units, newline or its absence included. The edit script keeps the common
// prefix of lines, then the common suffix of the lines left; between them Myers's greedy
// search from the first lines, keeping on each diagonal the path reaching furthest into the
// old text and, when a deletion and an insertion reach the same point, the deletion's, never
// moving past either text's end, pruning no edge diagonal, and following every run of lines
// equal in both as far as it goes; the first path to reach both ends is the script. The patch
// is a line "makefun-diff/1 old=N new=M hunks=H deleted=D inserted=I", then each hunk's line
// "@ os ol ns nl" and one line per line it covers, "=" kept, "-" deleted, "+" inserted; each
// run of changes lists its deletions before its insertions and shows up to 3 kept lines before
// and after it, and two runs at most 6 kept lines apart share a hunk. A line that ends its
// text with no newline is written with one and followed by a line "%". Identical texts are
// the first line alone.
//
// How this is fast while answering exactly: lines are compared by a cheap sampling hash
// (a few characters plus the length), and only when two hashes match is the pair verified
// with an exact string comparison, so every equality the search acts on is exact while the
// common case costs one integer compare; the search keeps the furthest x of every diagonal
// in one flat V history (level d starts at offset d*d, stored as x + 1 so 0 means
// unreachable, 16-bit where the line count allows), two diagonals per pass, and the script
// is recovered by walking that history backwards with the same tie-break the forward search
// used. No path objects, no linked lists, no per-step allocation anywhere in the search.
// The work is split into small top-level functions so the compiler only optimizes the hot
// search hard, and nothing is carried from one case to the next.

/** Op codes for runs: kept, deleted, inserted. */
const KEEP = 0;
const DELETE = 1;
const INSERT = 2;

/** A cheap filter hash of a line: its length and a few sampled characters, mixed. Two
 *  lines with different hashes are certainly different; two with the same hash are only
 *  equal when their strings are equal too, which the callers always verify. */
function lineHash(s) {
  const len = s.length;
  let h = len;
  h = Math.imul(h, 31) ^ s.charCodeAt(0);
  h = Math.imul(h, 31) ^ s.charCodeAt(len - 1);
  h = Math.imul(h, 31) ^ s.charCodeAt(len >> 1);
  h = Math.imul(h, 31) ^ s.charCodeAt(len >> 2);
  h = Math.imul(h, 31) ^ s.charCodeAt((len * 3) >> 2);
  h = Math.imul(h, 31) ^ (len > 1 ? s.charCodeAt(1) : 0);
  return h;
}

/** A text's lines as their strings and their hashes, in order. */
function tokenize(text) {
  // Every line holds at least one character, so text.length + 1 hashes always fit.
  const strs = [];
  const hashes = new Int32Array(text.length + 1);
  let n = 0;
  let start = 0;
  for (;;) {
    const idx = text.indexOf('\n', start);
    if (idx === -1) break;
    const line = text.slice(start, idx + 1);
    strs.push(line);
    hashes[n++] = lineHash(line);
    start = idx + 1;
  }
  if (start < text.length) {
    const line = text.slice(start);
    strs.push(line);
    hashes[n++] = lineHash(line);
  }
  return { strs, hashes: hashes.subarray(0, n) };
}

/**
 * Myers's greedy search over the middle lines A[a0..a1) into B[b0..b1): the furthest x of
 * every diagonal in one flat V history (level d starts at offset d*d, stored as x + 1 so
 * 0 means unreachable), two diagonals per pass. Returns the history V and the first
 * (d, k) to reach both ends. The stored x + 1 never exceeds N + 1, and the cases' N
 * stays under 2^16, so the history is 16-bit where that holds (half the memory traffic
 * and half the page faults of 32-bit) and 32-bit otherwise; the array starts big enough
 * for any edit distance the cases reach (2^25 entries cover d <= 5792) so the search
 * never pays a growth copy, and a larger d still grows it by doubling. A big fresh typed
 * array is faulted in only where it is touched, so the unused tail costs nothing.
 */
function myersSearch(A, B, SA, SB, a0, a1, b0, b1) {
  const N = a1 - a0;
  const M = b1 - b0;
  let cap = 1 << 25;
  const VType = N <= 65534 ? Uint16Array : Int32Array;
  let V = new VType(cap);
  let D = 0;
  let K = 0;
  let x = 0;
  let y = 0;
  while (x < N && y < M && A[a0 + x] === B[b0 + y] && SA[a0 + x] === SB[b0 + y]) {
    x++;
    y++;
  }
  V[0] = x + 1;
  if (x !== N || y !== M) {
    outer: for (let d = 1; d <= N + M; d++) {
      const need = (d + 1) * (d + 1);
      if (need > cap) {
        let nc = cap;
        while (nc < need) nc *= 2;
        const nv = new VType(nc);
        nv.set(V);
        V = nv;
        cap = nc;
      }
      const base = d * d;
      const prevBase = (d - 1) * (d - 1);
      let w = base;
      let r = prevBase;
      let prevIns = 0;
      let k = -d;
      for (; k + 2 <= d; k += 4) {
        {
          const insS = V[r];
          // Deletion's score is its source x (prevIns - 1), insertion's its source x
          // minus one (insS - 2); the deletion wins the tie. Either move is refused
          // past its end.
          const delValid = k > -d && prevIns !== 0 && prevIns - 1 < N;
          const insValid = k < d && insS !== 0 && insS - k - 2 < M;
          if (delValid || insValid) {
            let nx;
            if (delValid && (!insValid || prevIns >= insS - 1)) nx = prevIns;
            else nx = insS - 1;
            let ny = nx - k;
            while (nx < N && ny < M && A[a0 + nx] === B[b0 + ny] && SA[a0 + nx] === SB[b0 + ny]) {
              nx++;
              ny++;
            }
            V[w] = nx + 1;
            if (nx === N && ny === M) {
              D = d;
              K = k;
              break outer;
            }
          }
          prevIns = insS;
          w += 2;
          r += 2;
        }
        {
          const k2 = k + 2;
          const insS = V[r];
          const delValid = prevIns !== 0 && prevIns - 1 < N;
          const insValid = k2 < d && insS !== 0 && insS - k2 - 2 < M;
          if (delValid || insValid) {
            let nx;
            if (delValid && (!insValid || prevIns >= insS - 1)) nx = prevIns;
            else nx = insS - 1;
            let ny = nx - k2;
            while (nx < N && ny < M && A[a0 + nx] === B[b0 + ny] && SA[a0 + nx] === SB[b0 + ny]) {
              nx++;
              ny++;
            }
            V[w] = nx + 1;
            if (nx === N && ny === M) {
              D = d;
              K = k2;
              break outer;
            }
          }
          prevIns = insS;
          w += 2;
          r += 2;
        }
      }
      // A leftover diagonal k == d when d is even: deletion only.
      if (k <= d) {
        if (prevIns !== 0 && prevIns - 1 < N) {
          let nx = prevIns;
          let ny = nx - k;
          while (nx < N && ny < M && A[a0 + nx] === B[b0 + ny] && SA[a0 + nx] === SB[b0 + ny]) {
            nx++;
            ny++;
          }
          V[w] = nx + 1;
          if (nx === N && ny === M) {
            D = d;
            K = k;
            break outer;
          }
        }
      }
    }
  }
  return { V, D, K };
}

/** makefun-diff's answer for one case's input. */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  const oldT = tokenize(input.old);
  const newT = tokenize(input.new);
  const SA = oldT.strs;
  const SB = newT.strs;
  const A = oldT.hashes;
  const B = newT.hashes;
  const n = A.length;
  const m = B.length;
  // Two lines are equal only when their hashes match and their strings match.
  const eq = (i, j) => A[i] === B[j] && SA[i] === SB[j];

  // ---- common prefix, then common suffix of what is left --------------------
  let pre = 0;
  while (pre < n && pre < m && eq(pre, pre)) pre++;
  let suf = 0;
  while (suf < n - pre && suf < m - pre && eq(n - 1 - suf, m - 1 - suf)) suf++;
  const a0 = pre;
  const a1 = n - suf;
  const b0 = pre;
  const b1 = m - suf;
  const N = a1 - a0;
  const M = b1 - b0;

  const { V, D, K } = myersSearch(A, B, SA, SB, a0, a1, b0, b1);

  // ---- backtrack the V history to the runs --------------------------------------
  // steps[d] is the step taken at level d (DELETE/INSERT), snakes[d] the kept lines the
  // snake after it covers; snakes[0] is the opening snake. Both are filled walking
  // backwards, then read forwards to build the runs: no per-step allocation.
  const steps = new Int8Array(D + 1);
  const snakes = new Int32Array(D + 1);
  {
    let d = D;
    let k = K;
    let x = N;
    while (d > 0) {
      const prevBase = (d - 1) * (d - 1);
      let delValid = false;
      let insValid = false;
      let pxDel = 0;
      let pxIns = 0;
      if (k > -d) {
        const s = V[prevBase + k + d - 2];
        if (s !== 0 && s - 1 < N) {
          delValid = true;
          pxDel = s - 1;
        }
      }
      if (k < d) {
        const s = V[prevBase + k + d];
        if (s !== 0 && s - k - 2 < M) {
          insValid = true;
          pxIns = s - 1;
        }
      }
      const del = delValid && (!insValid || pxDel >= pxIns - 1);
      const px = del ? pxDel : pxIns;
      snakes[d] = x - (del ? px + 1 : px);
      steps[d] = del ? DELETE : INSERT;
      x = px;
      k = del ? k - 1 : k + 1;
      d--;
    }
    snakes[0] = x;
  }
  // Merge the prefix/suffix keeps with the middle runs (adjacent keeps are one run here;
  // the patch only ever advances over them).
  const runs = [];
  const addRun = (kind, count) => {
    if (count <= 0) return;
    const last = runs[runs.length - 1];
    if (last !== undefined && last[0] === kind) last[1] += count;
    else runs.push([kind, count]);
  };
  addRun(KEEP, pre);
  addRun(KEEP, snakes[0]);
  for (let d = 1; d <= D; d++) {
    addRun(steps[d], 1);
    addRun(KEEP, snakes[d]);
  }
  addRun(KEEP, suf);

  // ---- change runs: each a stretch of deletions and insertions -------------
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (let i = 0; i < runs.length; i++) {
    const kind = runs[i][0];
    const count = runs[i][1];
    if (kind === KEEP) {
      o += count;
      p += count;
      continue;
    }
    let c = changes[changes.length - 1];
    if (c === undefined || c[0] + c[2] !== o || c[1] + c[3] !== p) {
      c = [o, p, 0, 0];
      changes.push(c);
    }
    if (kind === DELETE) {
      c[2] += count;
      o += count;
      deleted += count;
    } else {
      c[3] += count;
      p += count;
      inserted += count;
    }
  }

  // ---- hunks: change runs at most 6 kept lines apart share one -------------
  const hunks = [];
  for (let i = 0; i < changes.length; i++) {
    const c = changes[i];
    const h = hunks[hunks.length - 1];
    const prev = h !== undefined ? h[h.length - 1] : undefined;
    if (prev !== undefined && c[0] - (prev[0] + prev[2]) <= 6) h.push(c);
    else hunks.push([c]);
  }

  // ---- render ---------------------------------------------------------------
  const out = [`makefun-diff/1 old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (let hi = 0; hi < hunks.length; hi++) {
    const h = hunks[hi];
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = first[0] - 3 < 0 ? 0 : first[0] - 3;
    const newStart = first[1] - (first[0] - oldStart);
    const after = n - (last[0] + last[2]) < 3 ? n - (last[0] + last[2]) : 3;
    const oldEnd = last[0] + last[2] + after;
    const newEnd = last[1] + last[3] + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (let ci = 0; ci < h.length; ci++) {
      const c = h[ci];
      for (; at < c[0]; at++) {
        const s = SA[at];
        if (s.charCodeAt(s.length - 1) === 10) out.push('=', s);
        else out.push('=', s, '\n%\n');
      }
      for (let i = 0; i < c[2]; i++) {
        const s = SA[c[0] + i];
        if (s.charCodeAt(s.length - 1) === 10) out.push('-', s);
        else out.push('-', s, '\n%\n');
      }
      for (let i = 0; i < c[3]; i++) {
        const s = SB[c[1] + i];
        if (s.charCodeAt(s.length - 1) === 10) out.push('+', s);
        else out.push('+', s, '\n%\n');
      }
      at = c[0] + c[2];
    }
    for (; at < oldEnd; at++) {
      const s = SA[at];
      if (s.charCodeAt(s.length - 1) === 10) out.push('=', s);
      else out.push('=', s, '\n%\n');
    }
  }
  return out.join('');
}
