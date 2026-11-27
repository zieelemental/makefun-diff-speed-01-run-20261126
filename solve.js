// A faster drop-in for makefun-diff 1.0.0: run(input) returns exactly the patch
// makefun-diff 1.0.0's diffPatch returns for { old, new }, two texts, as one
// string. Same rule, faster execution:
//
//  - Lines are interned to small integer ids (one shared dictionary for both
//    texts), so every line comparison in the search is an integer comparison.
//  - Myers's greedy search keeps only its furthest-x trace (one Int32Array per
//    edit depth d) instead of a linked list of path objects per (d, k): no
//    per-step allocation, no garbage-collector pressure. The trace is walked
//    back with the same tie-break (the deletion when both reach one point), so
//    the script it rebuilds is the reference's.
//  - The patch is built from the runs with plain pushes and one join; a kept,
//    deleted or inserted line is pushed as its op and its text, not a fresh
//    concatenation per line.

/** The kept lines a hunk shows before and after each change run. */
const CONTEXT = 3;

/** The patch's first word. */
const FORMAT = 'makefun-diff/1';

/** Run kinds, as numbers (faster than strings in the loops below). */
const KEEP = 1;
const DELETE = 2;
const INSERT = 3;

/**
 * A text's lines, each with its "\n" (the last one without, when the text does
 * not end in one), interned to integer ids in `dict` (shared by both texts).
 * `lines` collects the line strings (the patch prints them); `ids` their ids.
 */
function tokenize(text, dict, lines, ids) {
  let start = 0;
  const len = text.length;
  for (;;) {
    const nl = text.indexOf('\n', start);
    if (nl === -1) {
      if (start < len) {
        const line = text.slice(start);
        lines.push(line);
        let id = dict.get(line);
        if (id === undefined) {
          id = dict.size;
          dict.set(line, id);
        }
        ids.push(id);
      }
      return;
    }
    const line = text.slice(start, nl + 1);
    lines.push(line);
    let id = dict.get(line);
    if (id === undefined) {
      id = dict.size;
      dict.set(line, id);
    }
    ids.push(id);
    start = nl + 1;
  }
}

/**
 * Walk the trace back from (d, k, x) and rebuild the edit script's runs, in
 * order. The trace's rows hold, per edit depth, the furthest old position
 * reached on each diagonal (stored as x + 1, SENT for no path); the walk
 * applies the search's own rule at each step, so the script is the
 * reference's.
 */
const SENT = 0x40000000;

function backtrack(rows, d, k, x, n, m) {
  // Segments as [kind, count, ...], collected from the end backwards.
  const segs = [];
  let cd = d;
  let ck = k;
  let cx = x;
  while (cd > 0) {
    const prev = rows[cd - 1];
    const idx = ck + cd;
    const v1 = idx > 0 ? prev[idx - 2] : SENT;
    const v2 = idx < 2 * cd ? prev[idx] : SENT;
    const x1 = v1 - 1;
    const x2 = v2 - 1;
    const canRemove = v1 < n;
    const canAdd = x2 - ck < m;
    const byDel = canRemove ? v1 : -2;
    const byIns = canAdd ? x2 : -2;
    let px;
    let py;
    let isDel;
    if (byDel >= byIns) {
      isDel = true;
      px = x1;
      py = x1 - (ck - 1);
    } else {
      isDel = false;
      px = x2;
      py = x2 - (ck + 1);
    }
    const mx = px + (isDel ? 1 : 0);
    const snakeLen = cx - mx;
    if (snakeLen > 0) {
      segs.push(KEEP, snakeLen);
    }
    segs.push(isDel ? DELETE : INSERT, 1);
    cd--;
    ck = isDel ? ck - 1 : ck + 1;
    cx = px;
  }
  if (cx + 1 > 0) segs.push(KEEP, cx + 1);
  const runs = [];
  for (let i = segs.length - 2; i >= 0; i -= 2) {
    runs.push({ kind: segs[i], count: segs[i + 1] });
  }
  return runs;
}

/**
 * Myers's greedy search over the trimmed id arrays a (length n) and b (length
 * m), returning the edit script's runs, in order. The search is the
 * reference's: for d = 0, 1, 2, ... and each diagonal k = x - y from -d to d
 * in steps of 2, the furthest point a path of d edits reaches on k is one old
 * line past the (d-1)-point on k - 1 (a deletion) or one new line past the
 * (d-1)-point on k + 1 (an insertion), whichever lies further into the old
 * text, the deletion when both reach one point; a move past the end of either
 * text is no candidate; no diagonal is pruned at the edges; from that point
 * the path keeps every line equal in both as far as it can; the first path to
 * reach both ends is the script.
 */
function myersRuns(a, b, n, m) {
  const rows = [];
  // d = 0: the initial snake on diagonal 0.
  const row0 = new Int32Array(1);
  let x = -1;
  const lim0 = n < m ? n : m;
  while (x + 1 < lim0 && a[x + 1] === b[x + 1]) {
    x++;
  }
  row0[0] = x + 1;
  rows.push(row0);
  if (x + 1 >= n && x + 1 >= m) return backtrack(rows, 0, 0, x, n, m);
  for (let d = 1; d <= n + m; d++) {
    const dd = 2 * d;
    const row = new Int32Array(dd + 1);
    const prev = rows[d - 1];
    for (let k = -d; k <= d; k += 2) {
      const idx = k + d;
      // The (d-1)-points: k - 1 lives at prev[idx - 2] (valid when idx > 0),
      // k + 1 at prev[idx] (valid when idx < 2d); SENT is no path, and it
      // fails both bounds on its own, so no separate validity check is needed.
      const v1 = idx > 0 ? prev[idx - 2] : SENT;
      const v2 = idx < dd ? prev[idx] : SENT;
      const x1 = v1 - 1;
      const x2 = v2 - 1;
      const canRemove = v1 < n;
      const canAdd = x2 - k < m;
      if (!canRemove && !canAdd) {
        row[idx] = SENT;
        continue;
      }
      const byDel = canRemove ? v1 : -2;
      const byIns = canAdd ? x2 : -2;
      let xx;
      if (byDel >= byIns) {
        xx = x1 + 1;
      } else {
        xx = x2;
      }
      // The snake: y = xx - k, so it runs while xx + 1 < n and xx + 1 < m + k.
      const lim = n < m + k ? n : m + k;
      while (xx + 1 < lim && a[xx + 1] === b[xx + 1 - k]) {
        xx++;
      }
      row[idx] = xx + 1;
      if (xx + 1 >= n && xx + 1 >= m + k) {
        rows.push(row);
        return backtrack(rows, d, k, xx, n, m);
      }
    }
    rows.push(row);
  }
  throw new Error('makefun-diff: the search ended without reaching both ends');
}

/** A line as the patch writes it: its op, the line, and "%" on a line of its own when it had no newline. */
function pushLine(out, op, line) {
  if (line.endsWith('\n')) {
    out.push(op, line);
  } else {
    out.push(op, line, '\n%\n');
  }
}

/** makefun-diff 1.0.0's answer for one case's input. */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  const dict = new Map();
  const aLines = [];
  const bLines = [];
  const aIdsArr = [];
  const bIdsArr = [];
  tokenize(input.old, dict, aLines, aIdsArr);
  tokenize(input.new, dict, bLines, bIdsArr);
  const a = Int32Array.from(aIdsArr);
  const b = Int32Array.from(bIdsArr);
  const n = a.length;
  const m = b.length;
  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  while (prefix < n && prefix < m && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && a[n - 1 - suffix] === b[m - 1 - suffix]) suffix++;
  const runs = [];
  if (prefix > 0) runs.push({ kind: KEEP, count: prefix });
  runs.push(...myersRuns(a.subarray(prefix, n - suffix), b.subarray(prefix, m - suffix), n - prefix - suffix, m - prefix - suffix));
  if (suffix > 0) runs.push({ kind: KEEP, count: suffix });

  // The change runs: each a stretch of deletions and insertions between two kept lines, at old line o and new line p.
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
    let c = changes.length > 0 ? changes[changes.length - 1] : undefined;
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
      for (; at < c.o; at++) pushLine(out, '=', aLines[at]);
      for (let i = 0; i < c.dels; i++) pushLine(out, '-', aLines[c.o + i]);
      for (let i = 0; i < c.ins; i++) pushLine(out, '+', bLines[c.p + i]);
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) pushLine(out, '=', aLines[at]);
  }
  return out.join('');
}
