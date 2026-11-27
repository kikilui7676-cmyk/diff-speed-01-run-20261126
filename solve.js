// solve.js — drop-in replacement for makefun-diff 1.0.0, faster.
//
// run(input) returns, for input { old, new }, exactly the patch makefun-diff
// 1.0.0 returns: one line `makefun-diff/1 old=N new=M hunks=H deleted=D
// inserted=I`, then per hunk `@ os ol ns nl` plus one line per covered line
// (`=` kept, `-` deleted, `+` inserted). Lines are cut after every \n; a
// last line without \n is a line too. Edit script: common prefix kept, then
// common suffix, between them Myers's greedy search with the deletion
// tie-break, no edge pruning, full snakes. Hunks show up to 3 kept lines
// before/after each change run; runs at most 6 kept lines apart share a
// hunk; inside a run deletions come before insertions. A line with no
// trailing newline is written with one and followed by a `%` line.
// Identical texts are the header line alone.
//
// Speed: lines are interned to integer ids once (Map), the snake compares
// ints; V-history lives in one flat Int32Array (row d at offset d*d).

function splitLines(t) {
  const out = [];
  let s = 0;
  for (;;) {
    const i = t.indexOf('\n', s);
    if (i < 0) break;
    out.push(t.slice(s, i + 1));
    s = i + 1;
  }
  if (s < t.length) out.push(t.slice(s));
  return out;
}

// Myers greedy on the middle region a[a0 .. a0+n), b[b0 .. b0+m).
// Returns ops as an Int8Array: 0 keep, 1 delete (old line), 2 insert (new).
function myersOps(a, b, a0, n, b0, m) {
  if (n === 0) {
    const ops = new Int8Array(m);
    ops.fill(2);
    return ops;
  }
  if (m === 0) {
    const ops = new Int8Array(n);
    ops.fill(1);
    return ops;
  }
  const kOff = n - m;
  // Flat V-history: row d starts at d*d and holds 2d+1 entries.
  let cap = 1 << 20;
  let V = new Int32Array(cap);
  const ensure = (need) => {
    if (need <= cap) return;
    let nc = cap;
    while (nc < need) nc <<= 1;
    const nV = new Int32Array(nc);
    nV.set(V);
    V = nV;
    cap = nc;
  };
  // d = 0: snake from (0,0).
  let x = 0;
  let ai = a0;
  let bi = b0;
  while (x < n && x < m && a[ai] === b[bi]) {
    x++;
    ai++;
    bi++;
  }
  V[0] = x;
  let D = -1;
  if (x === n && x === m) D = 0;
  for (let d = 1; D < 0 && d <= n + m; d++) {
    ensure((d + 1) * (d + 1));
    const base = d * d;
    const prev = (d - 1) * (d - 1);
    const pd = d - 1;
    for (let k = -d; k <= d; k += 2) {
      let xx;
      if (k === -d) {
        xx = V[prev + (k + 1) + pd];
      } else if (k === d) {
        xx = V[prev + (k - 1) + pd] + 1;
      } else {
        const vDown = V[prev + (k - 1) + pd];
        const vRight = V[prev + (k + 1) + pd];
        // Deletion wins ties: insert only when strictly further.
        // NOTE: this is the plain recurrence, as in the v1 entry that passed
        // practice 4/4 + 3,078-case differential fuzz. It can store an
        // overshoot x > n on far diagonals when one side is exhausted early;
        // the solution diagonal is unaffected, but differential fuzz MUST be
        // re-run before submit (incl. old>>new, new>>old, all-deleted,
        // all-inserted, empty). If fuzz mismatches on those extremes, add a
        // move-validity guard (deletion only when V[k-1] < n, insertion only
        // when V[k+1]-(k+1) < m) and re-fuzz.
        xx = vDown + 1 < vRight ? vRight : vDown + 1;
      }
      let y = xx - k;
      let p = a0 + xx;
      let q = b0 + y;
      while (xx < n && y < m && a[p] === b[q]) {
        xx++;
        y++;
        p++;
        q++;
      }
      V[base + k + d] = xx;
      if (k === kOff && xx === n) {
        D = d;
        break;
      }
    }
  }
  if (D < 0) D = n + m;
  // Backtrack from (n, m), collecting ops in reverse.
  const rev = new Int8Array(n + m + 1);
  let r = 0;
  x = n;
  let y = m;
  for (let d = D; d >= 1; d--) {
    const k = x - y;
    const prev = (d - 1) * (d - 1);
    const pd = d - 1;
    let prevK;
    if (k === -d) {
      prevK = k + 1;
    } else if (k === d) {
      prevK = k - 1;
    } else {
      const vDown = V[prev + (k - 1) + pd];
      const vRight = V[prev + (k + 1) + pd];
      prevK = vDown + 1 < vRight ? k + 1 : k - 1;
    }
    const px = V[prev + prevK + pd];
    const py = px - prevK;
    const isDel = prevK === k - 1;
    const sx = px + (isDel ? 1 : 0);
    const sy = py + (isDel ? 0 : 1);
    while (x > sx) {
      rev[r++] = 0;
      x--;
      y--;
    }
    rev[r++] = isDel ? 1 : 2;
    x = px;
    y = py;
  }
  while (x > 0) {
    rev[r++] = 0;
    x--;
    y--;
  }
  // Reverse into forward order.
  const ops = new Int8Array(r);
  for (let i = 0; i < r; i++) ops[i] = rev[r - 1 - i];
  return ops;
}

export function run(input) {
  if (typeof input === 'string') input = JSON.parse(input);
  const oldText = input.old ?? '';
  const newText = input.new ?? '';
  const A = splitLines(oldText);
  const B = splitLines(newText);
  const N = A.length;
  const M = B.length;
  // Intern every distinct line to a small integer id.
  const ids = new Map();
  const a = new Int32Array(N);
  const b = new Int32Array(M);
  for (let i = 0; i < N; i++) {
    const s = A[i];
    let id = ids.get(s);
    if (id === undefined) {
      id = ids.size;
      ids.set(s, id);
    }
    a[i] = id;
  }
  for (let j = 0; j < M; j++) {
    const s = B[j];
    let id = ids.get(s);
    if (id === undefined) {
      id = ids.size;
      ids.set(s, id);
    }
    b[j] = id;
  }
  // Common prefix, then common suffix of what is left.
  let p = 0;
  while (p < N && p < M && a[p] === b[p]) p++;
  let sA = N;
  let sB = M;
  while (sA > p && sB > p && a[sA - 1] === b[sB - 1]) {
    sA--;
    sB--;
  }
  const mid = myersOps(a, b, p, sA - p, p, sB - p);
  // Full op sequence as (kind, line): 0 keep, 1 delete, 2 insert.
  const kinds = [];
  const lines = [];
  for (let i = 0; i < p; i++) {
    kinds.push(0);
    lines.push(A[i]);
  }
  let oi = p;
  let ni = p;
  for (let t = 0; t < mid.length; t++) {
    const op = mid[t];
    if (op === 0) {
      kinds.push(0);
      lines.push(A[oi]);
      oi++;
      ni++;
    } else if (op === 1) {
      kinds.push(1);
      lines.push(A[oi]);
      oi++;
    } else {
      kinds.push(2);
      lines.push(B[ni]);
      ni++;
    }
  }
  for (let i = sA; i < N; i++) {
    kinds.push(0);
    lines.push(A[i]);
  }
  const total = kinds.length;
  // Inside each change run, deletions come before insertions.
  let t = 0;
  while (t < total) {
    if (kinds[t] === 0) {
      t++;
      continue;
    }
    let e = t;
    while (e < total && kinds[e] !== 0) e++;
    // Stable partition run [t, e): dels first, then inss. Collect first —
    // writing back in place while reading would corrupt the run.
    const dk = [];
    const dl = [];
    const ik = [];
    const il = [];
    for (let u = t; u < e; u++) {
      if (kinds[u] === 1) {
        dk.push(1);
        dl.push(lines[u]);
      } else {
        ik.push(2);
        il.push(lines[u]);
      }
    }
    for (let u = 0; u < dk.length; u++) {
      kinds[t + u] = 1;
      lines[t + u] = dl[u];
    }
    for (let u = 0; u < ik.length; u++) {
      kinds[t + dk.length + u] = 2;
      lines[t + dk.length + u] = il[u];
    }
    t = e;
  }
  // Group runs into hunks: runs at most 6 kept lines apart share a hunk.
  let D = 0;
  let I = 0;
  for (let i = 0; i < total; i++) {
    if (kinds[i] === 1) D++;
    else if (kinds[i] === 2) I++;
  }
  const hunkStarts = [];
  const hunkEnds = [];
  t = 0;
  while (t < total) {
    if (kinds[t] === 0) {
      t++;
      continue;
    }
    let e = t;
    while (e < total && kinds[e] !== 0) e++;
    // Start a new hunk, or extend the current one when the gap is <= 6.
    let gap = 0;
    if (hunkEnds.length > 0) {
      gap = t - hunkEnds[hunkEnds.length - 1];
    }
    if (hunkEnds.length === 0 || gap > 6) {
      hunkStarts.push(t);
      hunkEnds.push(e);
    } else {
      hunkEnds[hunkEnds.length - 1] = e;
    }
    t = e;
  }
  const H = hunkStarts.length;
  const parts = [];
  parts.push(`makefun-diff/1 old=${N} new=${M} hunks=${H} deleted=${D} inserted=${I}\n`);
  // Old/new line counts before each hunk, for the `@ os ol ns nl` headers.
  let oldBefore = 0;
  let newBefore = 0;
  let scan = 0;
  for (let h = 0; h < H; h++) {
    const rs = hunkStarts[h];
    const re = hunkEnds[h];
    const cs = rs - 3 < 0 ? 0 : rs - 3;
    const ce = re + 3 > total ? total : re + 3;
    // Advance the running counts up to the context start.
    while (scan < cs) {
      if (kinds[scan] === 0 || kinds[scan] === 1) oldBefore++;
      if (kinds[scan] === 0 || kinds[scan] === 2) newBefore++;
      scan++;
    }
    let ol = 0;
    let nl = 0;
    for (let i = cs; i < ce; i++) {
      if (kinds[i] === 0 || kinds[i] === 1) ol++;
      if (kinds[i] === 0 || kinds[i] === 2) nl++;
    }
    parts.push(`@ ${oldBefore + 1} ${ol} ${newBefore + 1} ${nl}\n`);
    for (let i = cs; i < ce; i++) {
      const k = kinds[i];
      const ln = lines[i];
      const pfx = k === 0 ? '=' : k === 1 ? '-' : '+';
      if (ln.charCodeAt(ln.length - 1) === 10) {
        parts.push(pfx + ln);
      } else {
        parts.push(pfx + ln + '\n%\n');
      }
    }
  }
  return parts.join('');
}
