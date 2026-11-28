// solve.js — a faster drop-in for makefun-diff 1.0.0 (MIT).
//
// Same answers, byte for byte: the same line splitting, the same common
// prefix/suffix, the same Myers greedy search with make.fun's tie-break
// (furthest into the old text, deletion on a tie, no edge-diagonal pruning,
// snakes follow every run of equal lines), and the same hunking (3 lines of
// context, change runs at most 6 kept lines apart share a hunk).
//
// Faster by:
//  - lines are interned to one integer key each (content + newline flag in a
//    single Int32), so every line test in the search is one integer compare;
//  - the search keeps its diagonals in flat Int32Array rows with no per-step
//    allocation (the reference builds a linked list of components per path);
//  - the path is rebuilt from the recorded rows instead of carried along;
//  - the patch is assembled from the source pieces with no per-line string
//    building (each output line is pushed as its op, its text and its newline).
//
// Nothing is cached from one case to the next: the trace below is scratch
// workspace, and every entry it reads was written by the current call.

/** The patch's first word. */
const FORMAT = 'makefun-diff/1';

/** The kept lines a hunk shows before and after each change run. */
const CONTEXT = 3;

const KEEP = 0;
const DELETE = 1;
const INSERT = 2;

/**
 * The search's recorded rows, one flat Int32Array: row d holds the furthest
 * old-line count reached on each diagonal k = -d..d, at index d*d + k + d
 * (row d starts at d*d because rows 0..d-1 hold 1 + 3 + ... + (2d-1) = d*d
 * entries). -1 means that diagonal held no path at that d. Grown by
 * doubling as the search's edit distance grows.
 */
let trace = new Int32Array(1025 * 1025);
let traceCap = 1024;

function growTrace(d) {
  let cap = traceCap;
  while (cap < d) cap *= 2;
  // Keep the rows already recorded: the search reads row d-1 while writing d.
  const next = new Int32Array((cap + 1) * (cap + 1));
  next.set(trace.subarray(0, (traceCap + 1) * (traceCap + 1)));
  trace = next;
  traceCap = cap;
}

/**
 * One text's lines: parts are the text cut after every '\n' (the last part is
 * not a line when the text ends in '\n'); keys hold one integer per line, the
 * interned content id times two plus 1 when the line ends in '\n', 0 when it
 * is the last line and ends the text without one. Two lines are equal exactly
 * when their keys are equal.
 */
function tokenize(text, map) {
  const parts = text.split('\n');
  let n = parts.length;
  let bare = false;
  if (parts[n - 1] === '') n -= 1;
  else bare = true;
  const keys = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    let id = map.get(parts[i]);
    if (id === undefined) {
      id = map.size;
      map.set(parts[i], id);
    }
    keys[i] = id * 2 + 1;
  }
  if (bare && n > 0) keys[n - 1] -= 1;
  return { parts, n, bare, keys };
}

/**
 * The edit script's runs over the middle sections aK (length N) into bK
 * (length M): [{ kind, count }] with kind KEEP/DELETE/INSERT, in order. The
 * search is make.fun's: for d = 0, 1, ... and each diagonal k = -d..d in
 * steps of 2, the furthest point a path of d edits reaches on k comes from
 * the (d-1)-point on k-1 by a deletion or on k+1 by an insertion, whichever
 * lies further into the old text, the deletion when both reach one point; a
 * move past the end of either text is no candidate; from that point the path
 * follows every run of equal lines. The first path to reach both ends wins.
 * aK and bK are views of exactly the middle sections, so a read past either
 * end is undefined and ends a snake on its own (only xx < N is checked).
 */
function editRuns(aK, bK, N, M) {
  if (N === 0 && M === 0) return [];
  if (N === 0) return [[INSERT, M]];
  if (M === 0) return [[DELETE, N]];

  // d = 0: the snake from the first lines.
  let x = 0;
  let y = 0;
  while (x < N && aK[x] === bK[y]) {
    x++;
    y++;
  }
  trace[0] = x;
  let dFinal = 0;
  let kFinal = 0;
  if (x < N || y < M) {
    let done = false;
    for (let d = 1; d <= N + M && !done; d++) {
      if (d > traceCap) growTrace(d);
      const prevBase = (d - 1) * (d - 1);
      const curBase = d * d;
      // k = -d: only an insertion can reach it, from V_{d-1}[-(d-1)].
      let vUp = trace[prevBase];
      let curIdx = curBase;
      if (vUp >= 0 && vUp + d - 1 < M) {
        let xx = vUp;
        let yy = xx + d;
        while (xx < N && aK[xx] === bK[yy]) {
          xx++;
          yy++;
        }
        trace[curIdx] = xx;
        if (xx >= N && yy >= M) {
          dFinal = d;
          kFinal = -d;
          done = true;
        }
      } else trace[curIdx] = -1;
      // Middle diagonals: V_{d-1}[k-1] is the previous step's V_{d-1}[k+1].
      let vDown = vUp;
      let upIdx = prevBase + 2;
      curIdx += 2;
      for (let k = -d + 2; k <= d - 2 && !done; k += 2, upIdx += 2, curIdx += 2) {
        vUp = trace[upIdx];
        const canRemove = vDown >= 0 && vDown < N;
        const canAdd = vUp >= 0 && vUp - k - 1 < M;
        if (!canRemove && !canAdd) {
          trace[curIdx] = -1;
          vDown = vUp;
          continue;
        }
        // The candidate further into the old text; the deletion on a tie.
        const byDel = canRemove ? vDown + 1 : -2;
        const byIns = canAdd ? vUp : -2;
        let xx;
        let yy;
        if (byDel >= byIns) {
          xx = vDown + 1;
          yy = xx - k;
        } else {
          xx = vUp;
          yy = xx - k;
        }
        while (xx < N && aK[xx] === bK[yy]) {
          xx++;
          yy++;
        }
        trace[curIdx] = xx;
        if (xx >= N && yy >= M) {
          dFinal = d;
          kFinal = k;
          done = true;
          break;
        }
        vDown = vUp;
      }
      // k = d: only a deletion can reach it, from V_{d-1}[d-1] (carried).
      if (!done) {
        curIdx = curBase + 2 * d;
        if (vDown >= 0 && vDown < N) {
          let xx = vDown + 1;
          let yy = xx - d;
          while (xx < N && aK[xx] === bK[yy]) {
            xx++;
            yy++;
          }
          trace[curIdx] = xx;
          if (xx >= N && yy >= M) {
            dFinal = d;
            kFinal = d;
            done = true;
          }
        } else trace[curIdx] = -1;
      }
    }
  }

  // Walk the recorded rows back from the first path to reach both ends.
  // Each step's snake runs from the point its edit landed on to the row's
  // furthest point, so its length is read off the rows, never re-walked.
  const rev = [];
  let d = dFinal;
  let k = kFinal;
  x = N;
  y = M;
  while (d > 0) {
    const prevBase = (d - 1) * (d - 1);
    const vDown = k >= -d + 2 ? trace[prevBase + k + d - 2] : -1;
    const vUp = k <= d - 2 ? trace[prevBase + k + d] : -1;
    const canRemove = vDown >= 0 && vDown < N;
    const canAdd = vUp >= 0 && vUp - k - 1 < M;
    if (!canRemove && !canAdd) throw new Error('makefun-diff: the recorded path broke');
    const byDel = canRemove ? vDown + 1 : -2;
    const byIns = canAdd ? vUp : -2;
    let xStart;
    let yStart;
    let kind;
    if (byDel >= byIns) {
      xStart = vDown + 1;
      yStart = xStart - k;
      kind = DELETE;
    } else {
      xStart = vUp;
      yStart = xStart - k;
      kind = INSERT;
    }
    const keep = x - xStart;
    if (keep > 0) rev.push([KEEP, keep]);
    rev.push([kind, 1]);
    if (kind === DELETE) {
      x = xStart - 1;
      y = yStart;
      k = k - 1;
    } else {
      x = xStart;
      y = yStart - 1;
      k = k + 1;
    }
    d--;
  }
  if (x > 0) rev.push([KEEP, x]);

  // Reverse into order, merging runs of one kind the edits left adjacent.
  const runs = [];
  for (let i = rev.length - 1; i >= 0; i--) {
    const r = rev[i];
    const last = runs.length > 0 ? runs[runs.length - 1] : undefined;
    if (last !== undefined && last[0] === r[0]) last[1] += r[1];
    else runs.push([r[0], r[1]]);
  }
  return runs;
}

/** A line as the patch writes it, pushed as pieces: its op, its text, a newline, and "%" on a line of its own when it had none. */
function pushLine(out, op, text, i) {
  if (text.bare && i === text.n - 1) out.push(op, text.parts[i], '\n%\n');
  else out.push(op, text.parts[i], '\n');
}

/** make.fun's own patch of input.old into input.new, as one string. */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  // One shared vocabulary, so a line shared by both texts holds one key.
  const map = new Map();
  const a = tokenize(input.old, map);
  const b = tokenize(input.new, map);
  const n = a.n;
  const m = b.n;
  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  while (prefix < n && prefix < m && a.keys[prefix] === b.keys[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && a.keys[n - 1 - suffix] === b.keys[m - 1 - suffix]) suffix++;
  const runs = [];
  if (prefix > 0) runs.push([KEEP, prefix]);
  for (const r of editRuns(a.keys.subarray(prefix, n - suffix), b.keys.subarray(prefix, m - suffix), n - prefix - suffix, m - prefix - suffix)) {
    const last = runs.length > 0 ? runs[runs.length - 1] : undefined;
    if (last !== undefined && last[0] === r[0]) last[1] += r[1];
    else runs.push([r[0], r[1]]);
  }
  if (suffix > 0) {
    const last = runs.length > 0 ? runs[runs.length - 1] : undefined;
    if (last !== undefined && last[0] === KEEP) last[1] += suffix;
    else runs.push([KEEP, suffix]);
  }

  // The change runs: each a stretch of deletions and insertions between two kept lines, at old line o and new line p.
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (const r of runs) {
    if (r[0] === KEEP) {
      o += r[1];
      p += r[1];
      continue;
    }
    let c = changes.length > 0 ? changes[changes.length - 1] : undefined;
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (r[0] === DELETE) {
      c.dels += r[1];
      o += r[1];
      deleted += r[1];
    } else {
      c.ins += r[1];
      p += r[1];
      inserted += r[1];
    }
  }

  // The hunks: change runs at most 2 * CONTEXT kept lines apart share one.
  const hunks = [];
  for (const c of changes) {
    const h = hunks.length > 0 ? hunks[hunks.length - 1] : undefined;
    const prev = h !== undefined ? h[h.length - 1] : undefined;
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 2 * CONTEXT) h.push(c);
    else hunks.push([c]);
  }
  const out = [`${FORMAT} old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (const h of hunks) {
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = Math.max(0, first.o - CONTEXT);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(CONTEXT, n - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (const c of h) {
      for (; at < c.o; at++) pushLine(out, '=', a, at);
      for (let i = 0; i < c.dels; i++) pushLine(out, '-', a, c.o + i);
      for (let i = 0; i < c.ins; i++) pushLine(out, '+', b, c.p + i);
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) pushLine(out, '=', a, at);
  }
  return out.join('');
}
