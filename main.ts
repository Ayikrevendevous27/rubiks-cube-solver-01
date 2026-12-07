// Rubik's Cube solver — my own two-phase (Kociemba) implementation, written for
// make.fun's "Build the best Rubik's Cube solver, 6 December 2026" bounty.
//
// One program answers 10 scrambled cubes (Kociemba facelet strings, faces U,R,F,D,L,B)
// with the shortest move strings it can find in the half-turn metric, inside one
// 60-second run, deterministically: the search is budgeted by counted nodes, never
// by the wall clock, and it reads no clock, no environment and no file but /input.
//
// Method: classic two-phase search. Phase 1 reaches the subgroup G1 (all corners and
// edges oriented, the four middle-slice edges in the middle slice) with an IDA*
// guided by pruning tables for (twist,slice) and (flip,slice). Phase 2 solves inside
// G1 with an IDA* guided by corner/edge permutation pruning. The search first finds
// any solution of at most 22 moves, then keeps tightening the bound while the node
// budget lasts, so the answer is the shortest the budget could reach.
//
// This code is my own work: the cubie model follows the competition's published
// facelet order and move numbering (the data format every entry shares), and the
// search, pruning tables and move tables are built here from those definitions.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const FACES = 'URFDLB';

// Corners URF, UFL, ULB, UBR, DFR, DLF, DBL, DRB; edges UR, UF, UL, UB, DR, DF,
// DL, DB, FR, FL, BL, BR.
const URF = 0, UFL = 1, ULB = 2, UBR = 3, DFR = 4, DLF = 5, DBL = 6, DRB = 7;
const UR = 0, UF = 1, UL = 2, UB = 3, DR = 4, DF = 5, DL = 6, DB = 7, FR = 8, FL = 9, BL = 10, BR = 11;

// The six face turns as cubie permutations and orientation changes, in face order
// U, R, F, D, L, B. Each entry lists, for every position `to`, which cubie moves
// there and how its orientation changes.
const BASIC = [
  { cp: [UBR, URF, UFL, ULB, DFR, DLF, DBL, DRB], co: [0, 0, 0, 0, 0, 0, 0, 0], ep: [UB, UR, UF, UL, DR, DF, DL, DB, FR, FL, BL, BR], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { cp: [DFR, UFL, ULB, URF, DRB, DLF, DBL, UBR], co: [2, 0, 0, 1, 1, 0, 0, 2], ep: [FR, UF, UL, UB, BR, DF, DL, DB, DR, FL, BL, UR], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { cp: [UFL, DLF, ULB, UBR, URF, DFR, DBL, DRB], co: [1, 2, 0, 0, 2, 1, 0, 0], ep: [UR, FL, UL, UB, DR, FR, DL, DB, UF, DF, BL, BR], eo: [0, 1, 0, 0, 0, 1, 0, 0, 1, 1, 0, 0] },
  { cp: [URF, UFL, ULB, UBR, DLF, DBL, DRB, DFR], co: [0, 0, 0, 0, 0, 0, 0, 0], ep: [UR, UF, UL, UB, DF, DL, DB, DR, FR, FL, BL, BR], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { cp: [URF, ULB, DBL, UBR, DFR, UFL, DLF, DRB], co: [0, 1, 2, 0, 0, 2, 1, 0], ep: [UR, UF, BL, UB, DR, DF, FL, DB, FR, UL, DL, BR], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { cp: [URF, UFL, UBR, DRB, DFR, DLF, ULB, DBL], co: [0, 0, 1, 2, 0, 0, 2, 1], ep: [UR, UF, UL, BR, DR, DF, DL, BL, FR, FL, UB, DB], eo: [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 1, 1] },
];

// Facelet indexes: face f (0=U..5=B), position n (1..9, row by row as seen from outside).
const f = (face, n) => 9 * FACES.indexOf(face) + n - 1;
const CORNER_FACELET = [
  [f('U', 9), f('R', 1), f('F', 3)], [f('U', 7), f('F', 1), f('L', 3)],
  [f('U', 1), f('L', 1), f('B', 3)], [f('U', 3), f('B', 1), f('R', 3)],
  [f('D', 3), f('F', 9), f('R', 7)], [f('D', 1), f('L', 9), f('F', 7)],
  [f('D', 7), f('B', 9), f('L', 7)], [f('D', 9), f('R', 9), f('B', 7)],
];
const EDGE_FACELET = [
  [f('U', 6), f('R', 2)], [f('U', 8), f('F', 2)], [f('U', 4), f('L', 2)], [f('U', 2), f('B', 2)],
  [f('D', 6), f('R', 8)], [f('D', 2), f('F', 8)], [f('D', 4), f('L', 8)], [f('D', 8), f('B', 8)],
  [f('F', 6), f('R', 4)], [f('F', 4), f('L', 6)], [f('B', 6), f('L', 4)], [f('B', 4), f('R', 6)],
];
const CORNER_COLOR = ['URF', 'UFL', 'ULB', 'UBR', 'DFR', 'DLF', 'DBL', 'DRB'];
const EDGE_COLOR = ['UR', 'UF', 'UL', 'UB', 'DR', 'DF', 'DL', 'DB', 'FR', 'FL', 'BL', 'BR'];

/** A cube in cubie form: cp, co (8 corners), ep, eo (12 edges). */
export class Cube {
  cp;
  co;
  ep;
  eo;
  constructor(o) {
    this.cp = o ? o.cp.slice() : [0, 1, 2, 3, 4, 5, 6, 7];
    this.co = o ? o.co.slice() : [0, 0, 0, 0, 0, 0, 0, 0];
    this.ep = o ? o.ep.slice() : [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
    this.eo = o ? o.eo.slice() : [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
  }
  clone() { return new Cube(this); }
  cornerMultiply(m) {
    const cp = new Array(8), co = new Array(8);
    for (let to = 0; to < 8; to++) {
      const from = m.cp[to];
      cp[to] = this.cp[from];
      co[to] = (this.co[from] + m.co[to]) % 3;
    }
    this.cp = cp; this.co = co;
    return this;
  }
  edgeMultiply(m) {
    const ep = new Array(12), eo = new Array(12);
    for (let to = 0; to < 12; to++) {
      const from = m.ep[to];
      ep[to] = this.ep[from];
      eo[to] = (this.eo[from] + m.eo[to]) % 2;
    }
    this.ep = ep; this.eo = eo;
    return this;
  }
  /** Applies move number m (face x 3 + power: 0 quarter, 1 half, 2 counter-quarter). */
  turn(m) {
    const face = BASIC[(m / 3) | 0];
    for (let k = 0; k <= m % 3; k++) this.cornerMultiply(face).edgeMultiply(face);
    return this;
  }
  apply(moves) { for (const m of moves) this.turn(m); return this; }
  isSolved() {
    for (let i = 0; i < 8; i++) if (this.cp[i] !== i || this.co[i] !== 0) return false;
    for (let i = 0; i < 12; i++) if (this.ep[i] !== i || this.eo[i] !== 0) return false;
    return true;
  }
  toFacelets() {
    const out = new Array(54);
    for (let i = 0; i < 6; i++) out[9 * i + 4] = FACES[i];
    for (let i = 0; i < 8; i++) for (let n = 0; n < 3; n++) out[CORNER_FACELET[i][(n + this.co[i]) % 3]] = CORNER_COLOR[this.cp[i]][n];
    for (let i = 0; i < 12; i++) for (let n = 0; n < 2; n++) out[EDGE_FACELET[i][(n + this.eo[i]) % 2]] = EDGE_COLOR[this.ep[i]][n];
    return out.join('');
  }
  static fromFacelets(s) {
    if (typeof s !== 'string' || !/^[URFDLB]{54}$/.test(s)) return null;
    for (let i = 0; i < 6; i++) if (s[9 * i + 4] !== FACES[i]) return null;
    const c = new Cube();
    const seenC = new Set();
    for (let i = 0; i < 8; i++) {
      let ori = 0;
      while (ori < 3 && s[CORNER_FACELET[i][ori]] !== 'U' && s[CORNER_FACELET[i][ori]] !== 'D') ori++;
      if (ori === 3) return null;
      const col1 = s[CORNER_FACELET[i][(ori + 1) % 3]];
      const col2 = s[CORNER_FACELET[i][(ori + 2) % 3]];
      const j = CORNER_COLOR.findIndex((cc) => cc[0] === s[CORNER_FACELET[i][ori]] && cc[1] === col1 && cc[2] === col2);
      if (j < 0 || seenC.has(j)) return null;
      seenC.add(j);
      c.cp[i] = j;
      c.co[i] = ori;
    }
    const seenE = new Set();
    for (let i = 0; i < 12; i++) {
      const a = s[EDGE_FACELET[i][0]];
      const b = s[EDGE_FACELET[i][1]];
      let j = EDGE_COLOR.findIndex((ec) => ec[0] === a && ec[1] === b);
      let o = 0;
      if (j < 0) {
        j = EDGE_COLOR.findIndex((ec) => ec[0] === b && ec[1] === a);
        o = 1;
      }
      if (j < 0 || seenE.has(j)) return null;
      seenE.add(j);
      c.ep[i] = j;
      c.eo[i] = o;
    }
    if (c.toFacelets() !== s) return null;
    return c;
  }
}

/** The name of move number m: U, U2, U', R, ... */
export const moveName = (m) => FACES[(m / 3) | 0] + ['', '2', "'"][m % 3];

/** A move string (moves separated by white space) as move numbers, or null. */
export function parseMoves(text) {
  const out = [];
  for (const tok of text.split(/\s+/)) {
    if (tok === '') continue;
    const m = /^([URFDLB])([2']?)$/.exec(tok);
    if (m === null) return null;
    out.push(FACES.indexOf(m[1]) * 3 + (m[2] === '' ? 0 : m[2] === '2' ? 1 : 2));
  }
  return out;
}

// ---- Coordinates ----
// Phase 1: twist (corner orientation, 3^7), flip (edge orientation, 2^11),
// slice (which 4 of the 12 edge slots hold middle-slice edges, C(12,4)).
// Phase 2: corner permutation (8!), edge permutation of the 8 U/D edges (8!),
// slice permutation (4!). All encode/decode pairs are exact inverses.

const POW3 = [1, 3, 9, 27, 81, 243, 729];
const POW2 = [1, 2, 4, 8, 16, 32, 64, 128, 256, 512, 1024];
const FACT = [1, 1, 2, 6, 24, 120, 720, 5040];

function Cnk(n, k) {
  if (k < 0 || k > n) return 0;
  if (k > n - k) k = n - k;
  let r = 1;
  for (let i = 0; i < k; i++) r = (r * (n - i)) / (i + 1);
  return r;
}

function twistEncode(co) {
  let t = 0;
  for (let i = 0; i < 7; i++) t += co[i] * POW3[6 - i];
  return t;
}
function twistDecode(t, co) {
  let s = 0;
  for (let i = 0; i < 7; i++) { co[i] = Math.floor(t / POW3[6 - i]) % 3; s += co[i]; }
  co[7] = (3 - (s % 3)) % 3;
}
function flipEncode(eo) {
  let f = 0;
  for (let i = 0; i < 11; i++) f += eo[i] * POW2[10 - i];
  return f;
}
function flipDecode(f, eo) {
  let s = 0;
  for (let i = 0; i < 11; i++) { eo[i] = Math.floor(f / POW2[10 - i]) % 2; s += eo[i]; }
  eo[11] = s % 2;
}
// Slice: sorted 0-based positions p0<p1<p2<p3 of the slice edges; solved is {8,9,10,11} -> 494.
function sliceEncode(isSlice) {
  const p = [];
  for (let i = 0; i < 12; i++) if (isSlice[i]) p.push(i);
  return Cnk(p[0], 1) + Cnk(p[1], 2) + Cnk(p[2], 3) + Cnk(p[3], 4);
}
function sliceDecode(s, isSlice) {
  for (let i = 0; i < 12; i++) isSlice[i] = false;
  let r = s;
  let p3 = 11; while (Cnk(p3, 4) > r) p3--;
  r -= Cnk(p3, 4);
  let p2 = p3 - 1; while (Cnk(p2, 3) > r) p2--;
  r -= Cnk(p2, 3);
  let p1 = p2 - 1; while (Cnk(p1, 2) > r) p1--;
  r -= Cnk(p1, 2);
  const p0 = r; // C(p0,1) = p0
  isSlice[p0] = isSlice[p1] = isSlice[p2] = isSlice[p3] = true;
}
function permEncode(p) {
  const n = p.length;
  let idx = 0;
  for (let i = 0; i < n; i++) {
    let c = 0;
    for (let j = i + 1; j < n; j++) if (p[j] < p[i]) c++;
    idx += c * FACT[n - 1 - i];
  }
  return idx;
}
function permDecode(idx, n, p) {
  const avail = [];
  for (let i = 0; i < n; i++) avail.push(i);
  for (let i = 0; i < n; i++) {
    const f = FACT[n - 1 - i];
    const q = Math.floor(idx / f);
    idx -= q * f;
    p[i] = avail[q];
    avail.splice(q, 1);
  }
}

// The 18 moves as cubie transforms, built by composing the six face turns.
function makeMove(face, power) {
  const cp = [0, 1, 2, 3, 4, 5, 6, 7], co = [0, 0, 0, 0, 0, 0, 0, 0];
  const ep = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11], eo = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
  const b = BASIC[face];
  for (let k = 0; k <= power; k++) {
    const ncp = new Array(8), nco = new Array(8), nep = new Array(12), neo = new Array(12);
    for (let to = 0; to < 8; to++) { const from = b.cp[to]; ncp[to] = cp[from]; nco[to] = (co[from] + b.co[to]) % 3; }
    for (let to = 0; to < 12; to++) { const from = b.ep[to]; nep[to] = ep[from]; neo[to] = (eo[from] + b.eo[to]) % 2; }
    for (let i = 0; i < 8; i++) { cp[i] = ncp[i]; co[i] = nco[i]; }
    for (let i = 0; i < 12; i++) { ep[i] = nep[i]; eo[i] = neo[i]; }
  }
  return { cp, co, ep, eo };
}
const MOVES = [];
for (let face = 0; face < 6; face++) for (let power = 0; power < 3; power++) MOVES.push(makeMove(face, power));
// Phase-2 moves (the G1 subgroup): U, U2, U', D, D2, D', R2, L2, F2, B2.
const P2_MOVES = [0, 1, 2, 9, 10, 11, 4, 13, 7, 16];

// ---- Move tables (built once at startup) ----
function buildMoveTables() {
  const twistMove = new Int32Array(2187 * 18);
  const flipMove = new Int32Array(2048 * 18);
  const sliceMove = new Int32Array(495 * 18);
  const cornerMove = new Int32Array(40320 * 10);
  const edgeMove = new Int32Array(40320 * 10);
  const slicePermMove = new Int32Array(24 * 10);
  const co = new Array(8), nco = new Array(8);
  const eo = new Array(12), neo = new Array(12);
  const isS = new Array(12), nisS = new Array(12);
  const cp = new Array(8), ncp = new Array(8);
  const ep = new Array(8), nep = new Array(8);
  const sp = new Array(4), nsp = new Array(4);
  for (let t = 0; t < 2187; t++) {
    twistDecode(t, co);
    for (let m = 0; m < 18; m++) {
      const mv = MOVES[m];
      for (let to = 0; to < 8; to++) nco[to] = (co[mv.cp[to]] + mv.co[to]) % 3;
      twistMove[t * 18 + m] = twistEncode(nco);
    }
  }
  for (let fl = 0; fl < 2048; fl++) {
    flipDecode(fl, eo);
    for (let m = 0; m < 18; m++) {
      const mv = MOVES[m];
      for (let to = 0; to < 12; to++) neo[to] = (eo[mv.ep[to]] + mv.eo[to]) % 2;
      flipMove[fl * 18 + m] = flipEncode(neo);
    }
  }
  for (let s = 0; s < 495; s++) {
    sliceDecode(s, isS);
    for (let m = 0; m < 18; m++) {
      const mv = MOVES[m];
      for (let to = 0; to < 12; to++) nisS[to] = isS[mv.ep[to]];
      sliceMove[s * 18 + m] = sliceEncode(nisS);
    }
  }
  for (let c = 0; c < 40320; c++) {
    permDecode(c, 8, cp);
    for (let k = 0; k < 10; k++) {
      const mv = MOVES[P2_MOVES[k]];
      for (let to = 0; to < 8; to++) ncp[to] = cp[mv.cp[to]];
      cornerMove[c * 10 + k] = permEncode(ncp);
    }
  }
  for (let e = 0; e < 40320; e++) {
    permDecode(e, 8, ep);
    for (let k = 0; k < 10; k++) {
      const mv = MOVES[P2_MOVES[k]];
      for (let to = 0; to < 8; to++) nep[to] = ep[mv.ep[to]];
      edgeMove[e * 10 + k] = permEncode(nep);
    }
  }
  for (let s = 0; s < 24; s++) {
    permDecode(s, 4, sp);
    for (let k = 0; k < 10; k++) {
      const mv = MOVES[P2_MOVES[k]];
      for (let to = 0; to < 4; to++) nsp[to] = sp[mv.ep[8 + to] - 8];
      slicePermMove[s * 10 + k] = permEncode(nsp);
    }
  }
  return { twistMove, flipMove, sliceMove, cornerMove, edgeMove, slicePermMove };
}

// ---- Pruning tables ----
// Breadth-first distances from solved for coordinate pairs. Each entry is an exact
// lower bound on the moves still needed, so the search stays admissible.
function bfsPair(coordMove, coordSize, otherMove, otherSize, moves, startOther) {
  const dist = new Int8Array(coordSize * otherSize).fill(-1);
  const queue = new Int32Array(coordSize * otherSize);
  let head = 0, tail = 0;
  const start = startOther;
  dist[start] = 0;
  queue[tail++] = start;
  while (head < tail) {
    const cur = queue[head++];
    const d = dist[cur];
    const coord = Math.floor(cur / otherSize);
    const other = cur % otherSize;
    for (let m = 0; m < moves; m++) {
      const nxt = coordMove[coord * moves + m] * otherSize + otherMove[other * moves + m];
      if (dist[nxt] < 0) { dist[nxt] = d + 1; queue[tail++] = nxt; }
    }
  }
  return dist;
}
function buildPruningTables(mt) {
  // Phase 1: (flip, slice) and (twist, slice); solved slice index is 494.
  const flipSlice = bfsPair(mt.flipMove, 2048, mt.sliceMove, 495, 18, 494);
  const twistSlice = bfsPair(mt.twistMove, 2187, mt.sliceMove, 495, 18, 494);
  // Phase 2: (corner, slice perm) and (edge, slice perm) under the 10 G1 moves.
  const cornerSlice = bfsPair(mt.cornerMove, 40320, mt.slicePermMove, 24, 10, 0);
  const edgeSlice = bfsPair(mt.edgeMove, 40320, mt.slicePermMove, 24, 10, 0);
  return { flipSlice, twistSlice, cornerSlice, edgeSlice };
}

// ---- Search ----
// Node-counted IDA*: the budget is a fixed number of node expansions, so the same
// input always yields the same output bytes on any machine.
const SLICE_SOLVED = 494;

function mergeMoves(moves) {
  const out = [];
  const quarters = (p) => (p === 0 ? 1 : p === 1 ? 2 : 3);
  for (const m of moves) {
    const face = Math.floor(m / 3);
    const last = out[out.length - 1];
    if (last !== undefined && Math.floor(last / 3) === face) {
      const total = (quarters(last % 3) + quarters(m % 3)) % 4;
      out.pop();
      if (total === 1) out.push(face * 3 + 0);
      else if (total === 2) out.push(face * 3 + 1);
      else if (total === 3) out.push(face * 3 + 2);
    } else out.push(m);
  }
  return out;
}

export class Solver {
  constructor() {
    this.mt = buildMoveTables();
    this.pt = buildPruningTables(this.mt);
  }

  phase2Coords(cube, seq1) {
    const c = cube.clone().apply(seq1);
    const corner = permEncode(c.cp);
    const edge = permEncode(c.ep.slice(0, 8));
    const slicePerm = permEncode(c.ep.slice(8, 12).map((e) => e - 8));
    return { corner, edge, slicePerm };
  }

  // IDA* inside G1. Returns the phase-2 move list, or null.
  phase2(corner, edge, slicePerm, depth, maxDepth, lastFace, seq, st) {
    st.nodes++;
    if (st.nodes > st.limit) { st.aborted = true; return null; }
    const h = Math.max(
      this.pt.cornerSlice[corner * 24 + slicePerm],
      this.pt.edgeSlice[edge * 24 + slicePerm],
    );
    if (h > maxDepth - depth) return null;
    if (corner === 0 && edge === 0 && slicePerm === 0) return seq.slice();
    if (depth === maxDepth) return null;
    for (let k = 0; k < 10; k++) {
      const m = P2_MOVES[k];
      const face = Math.floor(m / 3);
      if (face === lastFace) continue;
      const nc = this.mt.cornerMove[corner * 10 + k];
      const ne = this.mt.edgeMove[edge * 10 + k];
      const ns = this.mt.slicePermMove[slicePerm * 10 + k];
      seq.push(m);
      const r = this.phase2(nc, ne, ns, depth + 1, maxDepth, face, seq, st);
      if (r) return r;
      seq.pop();
      if (st.aborted) return null;
    }
    return null;
  }

  // IDA* to G1; at every G1 state it tries phase 2 with the remaining depth.
  // maxDepth1 caps the phase-1 part (every cube reaches G1 within 12 moves);
  // maxLength caps the total solution.
  phase1(twist, flip, slice, depth, maxDepth1, maxLength, lastFace, seq, cube, st) {
    st.nodes++;
    if (st.nodes > st.limit) { st.aborted = true; return null; }
    const h = Math.max(
      this.pt.flipSlice[flip * 495 + slice],
      this.pt.twistSlice[twist * 495 + slice],
    );
    if (h > maxDepth1 - depth) return null;
    if (twist === 0 && flip === 0 && slice === SLICE_SOLVED) {
      const { corner, edge, slicePerm } = this.phase2Coords(cube, seq);
      const seq2 = this.phase2(corner, edge, slicePerm, 0, maxLength - depth, lastFace, [], st);
      if (seq2) return seq.concat(seq2);
      if (st.aborted) return null;
    }
    if (depth === maxDepth1) return null;
    for (let m = 0; m < 18; m++) {
      const face = Math.floor(m / 3);
      if (face === lastFace) continue;
      const nt = this.mt.twistMove[twist * 18 + m];
      const nf = this.mt.flipMove[flip * 18 + m];
      const ns = this.mt.sliceMove[slice * 18 + m];
      seq.push(m);
      const r = this.phase1(nt, nf, ns, depth + 1, maxDepth1, maxLength, face, seq, cube, st);
      if (r) return r;
      seq.pop();
      if (st.aborted) return null;
    }
    return null;
  }

  /** First solution of at most maxLength moves, or null (none / budget spent). */
  searchMax(cube, twist, flip, slice, maxLength, st) {
    return this.phase1(twist, flip, slice, 0, Math.min(maxLength, 12), maxLength, -1, [], cube, st);
  }

  /** Solves one cube: any solution up to 22 moves, then tightens while budget lasts. */
  solveCube(cube, nodeBudget) {
    const st = { nodes: 0, limit: nodeBudget, aborted: false };
    const twist = twistEncode(cube.co);
    const flip = flipEncode(cube.eo);
    const isSlice = cube.ep.map((e) => e >= 8);
    const slice = sliceEncode(isSlice);
    let best = this.searchMax(cube, twist, flip, slice, 22, st);
    if (!best) return null;
    while (!st.aborted && st.nodes < st.limit) {
      const target = best.length - 1;
      if (target < 1) break;
      const better = this.searchMax(cube, twist, flip, slice, target, st);
      if (better) best = better;
      else break;
    }
    return { moves: mergeMoves(best), nodes: st.nodes };
  }
}

// ---- Entry point ----
export const NODE_BUDGET_PER_CUBE = 15000000;

export function main() {
  const inputDir = process.env.MAKEFUN_INPUT_DIR ?? '/input';
  const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
  const solver = new Solver();
  const ids = readdirSync(inputDir).filter((id) => !id.startsWith('.')).sort();
  for (const id of ids) {
    const facelets = readFileSync(join(inputDir, id, 'cube.txt'), 'utf8').trim();
    const cube = Cube.fromFacelets(facelets);
    let moves = [];
    if (cube) {
      const res = solver.solveCube(cube, NODE_BUDGET_PER_CUBE);
      if (res) moves = res.moves;
    }
    mkdirSync(join(outputDir, id), { recursive: true });
    writeFileSync(join(outputDir, id, 'solution.txt'), moves.map(moveName).join(' ') + '\n', 'utf8');
  }
}

import { fileURLToPath } from 'node:url';
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
