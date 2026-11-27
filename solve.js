// A faster drop-in for makefun-diff 1.0.0: run(input) returns exactly the patch
// makefun-diff 1.0.0 returns for { old, new }, computed with the same edit-script
// rule (longest common prefix, then suffix; between them Myers's greedy search,
// furthest into the old text wins, the deletion on a tie, every equal run followed
// to its end, no edge pruning) and the same patch format. The search here keeps
// the furthest-x values of every edit count in one flat Int32Array (level d at
// offset d*d) instead of a linked list of path objects per state, and compares
// lines as integer ids, so the same search runs with a far smaller constant. The
// winning path is recovered by walking the stored levels back with the same
// candidate rule that built them.

const FORMAT = 'makefun-diff/1';
const CONTEXT = 3;
const KEEP = 0;
const DELETE = 1;
const INSERT = 2;
const OPCHAR = ['=', '-', '+'];

// Scratch for the search levels, grown as needed and reused across calls (run is
// synchronous, so one buffer is safe). Level d occupies [d*d, d*d + 2*d + 1).
let scratch = new Int32Array(1 << 16);

function ensureScratch(levels) {
  const need = levels * levels;
  if (need <= scratch.length) return;
  let cap = scratch.length;
  while (cap < need) cap *= 2;
  const grown = new Int32Array(cap);
  grown.set(scratch);
  scratch = grown;
}

/**
 * Split a text into its lines' parts (the text cut after every "\n") and map each
 * distinct line to an integer id. A line is its part plus its "\n"; the last line
 * of a text that does not end in "\n" is bare and is a different line from the
 * same part with one, so bare lines take ids outside the shared map: the two
 * texts' bare lines share an id only when their parts are equal.
 */
function tokenize(text, ids, bareBox) {
  const parts = text.split('\n');
  const last = parts.length - 1;
  const bare = parts[last] !== '';
  const count = bare ? parts.length : last;
  const lineIds = new Int32Array(count);
  const plain = bare ? count - 1 : count;
  for (let i = 0; i < plain; i++) {
    let id = ids.get(parts[i]);
    if (id === undefined) {
      id = ids.size;
      ids.set(parts[i], id);
    }
    lineIds[i] = id;
  }
  if (bare) {
    // Bare lines take negative ids (map ids are never negative): the first
    // bare line seen takes -1, and a later bare line shares it only when its
    // part equals the first one's, else it takes -2.
    const i = count - 1;
    if (bareBox.part === null) {
      bareBox.part = parts[i];
      lineIds[i] = -1;
    } else {
      lineIds[i] = bareBox.part === parts[i] ? -1 : -2;
    }
  }
  return { parts, count, bare, lineIds };
}

/**
 * The runs of the edit script of a into b (line-id arrays), by the search the
 * header names. Returns an array of [kind, count] in order.
 */
function editRuns(a, b) {
  const n = a.length;
  const m = b.length;
  if (n === 0) return m === 0 ? [] : [[INSERT, m]];
  if (m === 0) return [[DELETE, n]];

  let x0 = 0;
  while (x0 < n && x0 < m && a[x0] === b[x0]) x0++;
  if (x0 >= n && x0 >= m) return x0 > 0 ? [[KEEP, x0]] : [];

  let foundD = -1;
  let foundK = 0;
  let prevOff = 0;
  scratch[0] = x0;
  for (let d = 1; d <= n + m; d++) {
    ensureScratch(d + 1);
    const curOff = d * d;
    const twoD = 2 * d;
    scratch.fill(-1, curOff, curOff + twoD + 1);
    for (let j = 0; j <= twoD; j++) {
      const k = j - d;
      // The deletion candidate (diagonal k - 1 at level d - 1, prev index j - 2)
      // is taken unless the insertion candidate (diagonal k + 1, prev index j)
      // reaches strictly further into the old text.
      let x = -1;
      if (j >= 2) {
        const xp = scratch[prevOff + j - 2];
        if (xp >= 0 && xp < n) x = xp + 1;
      }
      if (j <= twoD - 2) {
        const xp = scratch[prevOff + j];
        if (xp >= 0 && xp - k <= m && xp > x) x = xp;
      }
      if (x < 0) continue;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      scratch[curOff + j] = x;
      if (x >= n && y >= m) {
        foundD = d;
        foundK = k;
        break;
      }
    }
    if (foundD >= 0) break;
    prevOff = curOff;
  }
  if (foundD < 0) throw new Error('makefun-diff: the search ended without reaching both ends');

  // Walk the levels back from the found state, collecting segments in reverse:
  // each level contributes one edit and the run of equal lines that followed it.
  const segments = [];
  let k = foundK;
  for (let d = foundD; d >= 1; d--) {
    const x = scratch[d * d + (k + d)];
    const prevOffD = (d - 1) * (d - 1);
    const j = k + d;
    let canDel = false;
    let xDel = -1;
    if (j >= 2) {
      const xp = scratch[prevOffD + j - 2];
      if (xp >= 0 && xp < n) {
        canDel = true;
        xDel = xp + 1;
      }
    }
    let canIns = false;
    let xIns = -1;
    if (j <= 2 * d - 2) {
      const xp = scratch[prevOffD + j];
      if (xp >= 0 && xp - k <= m) {
        canIns = true;
        xIns = xp;
      }
    }
    let kind;
    let xMove;
    if (canDel && (!canIns || xDel >= xIns)) {
      kind = DELETE;
      xMove = xDel;
    } else {
      kind = INSERT;
      xMove = xIns;
    }
    const snake = x - xMove;
    if (snake > 0) segments.push([KEEP, snake]);
    segments.push([kind, 1]);
    k = kind === DELETE ? k - 1 : k + 1;
  }
  if (x0 > 0) segments.push([KEEP, x0]);

  // Reverse into order and merge neighbouring runs of one kind.
  const runs = [];
  for (let i = segments.length - 1; i >= 0; i--) {
    const kind = segments[i][0];
    const count = segments[i][1];
    const tail = runs[runs.length - 1];
    if (tail !== undefined && tail[0] === kind) tail[1] += count;
    else runs.push([kind, count]);
  }
  return runs;
}

/** makefun-diff 1.0.0's patch of input.old into input.new, computed faster. */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  const ids = new Map();
  const bareBox = { part: null };
  const ta = tokenize(input.old, ids, bareBox);
  const tb = tokenize(input.new, ids, bareBox);
  const a = ta.lineIds;
  const b = tb.lineIds;
  const n = ta.count;
  const m = tb.count;

  let prefix = 0;
  while (prefix < n && prefix < m && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && a[n - 1 - suffix] === b[m - 1 - suffix]) suffix++;

  const runs = [];
  if (prefix > 0) runs.push([KEEP, prefix]);
  const mid = editRuns(a.subarray(prefix, n - suffix), b.subarray(prefix, m - suffix));
  for (let i = 0; i < mid.length; i++) runs.push(mid[i]);
  if (suffix > 0) runs.push([KEEP, suffix]);

  // The change runs: stretches of deletions and insertions between kept lines.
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

  // The hunks: change runs at most 2 * CONTEXT kept lines apart share one.
  const hunks = [];
  for (let i = 0; i < changes.length; i++) {
    const c = changes[i];
    const h = hunks[hunks.length - 1];
    const prev = h !== undefined ? h[h.length - 1] : undefined;
    if (prev !== undefined && c[0] - (prev[0] + prev[2]) <= 2 * CONTEXT) h.push(c);
    else hunks.push([c]);
  }

  const out = [`${FORMAT} old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  const aParts = ta.parts;
  const bParts = tb.parts;
  const pushLine = (op, t, idx) => {
    if (t.bare && idx === t.count - 1) out.push(op, t.parts[idx], '\n%\n');
    else out.push(op, t.parts[idx], '\n');
  };
  for (let hi = 0; hi < hunks.length; hi++) {
    const h = hunks[hi];
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = Math.max(0, first[0] - CONTEXT);
    const newStart = first[1] - (first[0] - oldStart);
    const after = Math.min(CONTEXT, n - (last[0] + last[2]));
    const oldEnd = last[0] + last[2] + after;
    const newEnd = last[1] + last[3] + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (let ci = 0; ci < h.length; ci++) {
      const c = h[ci];
      for (; at < c[0]; at++) pushLine(OPCHAR[KEEP], ta, at);
      for (let i = 0; i < c[2]; i++) pushLine(OPCHAR[DELETE], ta, c[0] + i);
      for (let i = 0; i < c[3]; i++) pushLine(OPCHAR[INSERT], tb, c[1] + i);
      at = c[0] + c[2];
    }
    for (; at < oldEnd; at++) pushLine(OPCHAR[KEEP], ta, at);
  }
  return out.join('');
}
