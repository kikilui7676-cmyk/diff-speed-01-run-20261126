// diff-speed v4 — fast drop-in for makefun-diff 1.0.0.
//
// Same patch as the house baseline on every input, faster:
//  - every distinct line is interned to a small int, so the hot
//    loops compare ints instead of strings
//  - the common prefix and suffix are trimmed, then Myers greedy
//    runs on the middle only
//  - greedy keeps, on each diagonal, the path furthest into the
//    old text; a deletion wins over an insertion when both reach
//    the same point (jsdiff takes the insertion's)
//  - V-history is kept as one Int32Array per depth for the
//    backtrack; a move that would step past either text's end is
//    never taken, so no diagonal can overshoot and poison a later
//    one (a dead diagonal stores -1 and contributes nothing)
//  - rendering groups each change run's deletions before its
//    insertions, merges runs at most 6 kept lines apart, and shows
//    up to 3 kept lines of context on each side

export function run(input) {
  const oldLines = splitLines(input.old);
  const newLines = splitLines(input.new);
  const n = oldLines.length;
  const m = newLines.length;

  const ids = new Map();
  const A = new Int32Array(n);
  const B = new Int32Array(m);
  let nextId = 0;
  for (let i = 0; i < n; i++) {
    const s = oldLines[i];
    let id = ids.get(s);
    if (id === undefined) { id = nextId++; ids.set(s, id); }
    A[i] = id;
  }
  for (let j = 0; j < m; j++) {
    const s = newLines[j];
    let id = ids.get(s);
    if (id === undefined) { id = nextId++; ids.set(s, id); }
    B[j] = id;
  }

  // Common prefix, then common suffix.
  const lim = n < m ? n : m;
  let p = 0;
  while (p < lim && A[p] === B[p]) p++;
  const rem = (n - p) < (m - p) ? (n - p) : (m - p);
  let sfx = 0;
  while (sfx < rem && A[n - 1 - sfx] === B[m - 1 - sfx]) sfx++;
  const N = n - p - sfx;
  const M = m - p - sfx;
  const Am = A.subarray(p, p + N);
  const Bm = B.subarray(p, p + M);

  // Myers greedy forward pass. Each depth writes its own V row
  // (one Int32Array per depth, indexed k+d); the row is both the
  // search state and the history the backtrack needs, so no value
  // is ever written twice.
  const rows = [];
  let prev = null;
  let D = -1;
  for (let d = 0; d <= N + M; d++) {
    const row = new Int32Array(2 * d + 1);
    const offPrev = d - 1;
    for (let k = -d; k <= d; k += 2) {
      const ki = k + d;
      let x;
      if (d === 0) {
        x = 0;
      } else if (k === -d) {
        // Insertion only: step in from diagonal k+1.
        const pv = prev[k + 1 + offPrev];
        if (pv < 0 || pv - k > M) { row[ki] = -1; continue; }
        x = pv;
      } else if (k === d) {
        // Deletion only: step in from diagonal k-1.
        const pv = prev[k - 1 + offPrev];
        if (pv < 0 || pv >= N) { row[ki] = -1; continue; }
        x = pv + 1;
      } else {
        const pvDel = prev[k - 1 + offPrev];
        const pvIns = prev[k + 1 + offPrev];
        const delOk = pvDel >= 0 && pvDel < N;
        const insOk = pvIns >= 0 && pvIns - k <= M;
        if (!delOk && !insOk) { row[ki] = -1; continue; }
        if (insOk && (!delOk || pvIns > pvDel + 1)) x = pvIns;
        else x = pvDel + 1;
      }
      let y = x - k;
      while (x < N && y < M && Am[x] === Bm[y]) { x++; y++; }
      row[ki] = x;
      if (D < 0 && x >= N && y >= M) D = d;
    }
    rows.push(row);
    prev = row;
    if (D >= 0) break;
  }

  // Backtrack the script. midOps collects flat triples
  // (type, oldIdx, newIdx) in reverse (type 0 keep, 1 delete,
  // 2 insert; -1 where unused).
  // The previous diagonal is found by replaying the forward pass's
  // own choice from V[d-1]; the keeps between the move's endpoint
  // and (x, y) are the snake. (Walking back along equal lines
  // instead would overshoot the snake start whenever the line
  // before it also happens to match.)
  const midOps = [];
  let x = N, y = M;
  let d = D;
  while (d > 0) {
    const k = x - y;
    const row = rows[d - 1];
    const offPrev = d - 1;
    let prevK, tookDel;
    if (k === -d) { prevK = k + 1; tookDel = false; }
    else if (k === d) { prevK = k - 1; tookDel = true; }
    else {
      const pvDel = row[k - 1 + offPrev];
      const pvIns = row[k + 1 + offPrev];
      const delOk = pvDel >= 0 && pvDel < N;
      const insOk = pvIns >= 0 && pvIns - k <= M;
      if (insOk && (!delOk || pvIns > pvDel + 1)) { prevK = k + 1; tookDel = false; }
      else { prevK = k - 1; tookDel = true; }
    }
    const px = row[prevK + offPrev];
    const py = px - prevK;
    const ex = tookDel ? px + 1 : px;
    const ey = tookDel ? py : py + 1;
    while (x > ex && y > ey) { x--; y--; midOps.push(0, x, y); }
    if (tookDel) { x--; midOps.push(1, x, -1); }
    else { y--; midOps.push(2, -1, y); }
    d--;
  }
  while (x > 0 && y > 0) { x--; y--; midOps.push(0, x, y); }

  // Full op list over both texts, flat triples (type, oldIdx, newIdx):
  // type 0 keep, 1 delete, 2 insert; -1 where an index is unused.
  // Flat numbers, not one small array per op, to keep the garbage
  // collector out of the timed path.
  const ops = [];
  let deleted = 0, inserted = 0;
  for (let i = 0; i < p; i++) ops.push(0, i, i);
  for (let i = midOps.length - 3; i >= 0; i -= 3) {
    const t = midOps[i], oi = midOps[i + 1], ni = midOps[i + 2];
    if (t === 0) ops.push(0, p + oi, p + ni);
    else if (t === 1) { ops.push(1, p + oi, -1); deleted++; }
    else { ops.push(2, -1, p + ni); inserted++; }
  }
  for (let i = 0; i < sfx; i++) ops.push(0, n - sfx + i, m - sfx + i);
  const nOps = ops.length / 3;

  // Change runs, merging runs at most 6 kept lines apart.
  const runs = [];
  for (let i = 0; i < nOps;) {
    if (ops[i * 3] === 0) { i++; continue; }
    let j = i;
    while (j < nOps && ops[j * 3] !== 0) j++;
    runs.push([i, j]);
    i = j;
  }
  const hunks = [];
  for (const r of runs) {
    const last = hunks[hunks.length - 1];
    if (last && r[0] - last[1] <= 6) last[1] = r[1];
    else hunks.push([r[0], r[1]]);
  }

  // Render the patch.
  const out = [];
  out.push(`makefun-diff/1 old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`);
  let opIdx = 0;
  let oldPos = 0, newPos = 0;
  for (const h of hunks) {
    const rs = h[0], re = h[1];
    let hs = rs, he = re, c = 0;
    while (hs > 0 && c < 3 && ops[(hs - 1) * 3] === 0) { hs--; c++; }
    c = 0;
    while (he < nOps && c < 3 && ops[he * 3] === 0) { he++; c++; }
    while (opIdx < hs) {
      const t = ops[opIdx++ * 3];
      if (t !== 2) oldPos++;
      if (t !== 1) newPos++;
    }
    let ol = 0, nl = 0;
    for (let k = hs; k < he; k++) {
      const t = ops[k * 3];
      if (t !== 2) ol++;
      if (t !== 1) nl++;
    }
    out.push(`@ ${oldPos + 1} ${ol} ${newPos + 1} ${nl}\n`);
    let k = hs;
    while (k < he) {
      const t = ops[k * 3];
      if (t === 0) {
        pushLine(out, '=', oldLines[ops[k * 3 + 1]]);
        oldPos++; newPos++; k++;
      } else {
        let j = k;
        while (j < he && ops[j * 3] !== 0) j++;
        for (let q = k; q < j; q++) {
          if (ops[q * 3] === 1) { pushLine(out, '-', oldLines[ops[q * 3 + 1]]); oldPos++; }
        }
        for (let q = k; q < j; q++) {
          if (ops[q * 3] === 2) { pushLine(out, '+', newLines[ops[q * 3 + 2]]); newPos++; }
        }
        k = j;
      }
    }
    opIdx = he;
  }
  return out.join('');
}

// A text is cut after every \n; a last line with no \n is a line too.
function splitLines(text) {
  const lines = [];
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) { lines.push(text.slice(start, i + 1)); start = i + 1; }
  }
  if (start < text.length) lines.push(text.slice(start));
  return lines;
}

// A line that ends its text with no newline is written with one and
// followed by a line %.
function pushLine(out, prefix, text) {
  out.push(prefix);
  out.push(text);
  if (!text.endsWith('\n')) out.push('\n%\n');
}
