'use strict';
/**
 * PolyTrack random track generator  (v2 - big curves)
 * ---------------------------------------------------------------
 * Builds a random point-to-point track: START -> road -> CHECKPOINTS -> FINISH
 * and prints a PolyTrack import code you can paste into the game.
 *
 * Usage:
 *   node polytrack_generator.js
 *   node polytrack_generator.js --seed 42 --pieces 30 --turn 0.4
 *   node polytrack_generator.js --env Winter --out track_code.txt --preview track_preview.txt
 *   node polytrack_generator.js --plain          (skip the self-review, just one random track)
 *   node polytrack_generator.js --tries 100 --refine 1000   (review harder)
 *
 * Confirmed piece IDs (decoded from real exported tracks):
 *   0 = straight, 5 = start, 6 = finish, 36 = curve, 75 = checkpoint, ramps = see RAMPS below
 *
 * RAMPS (measured from real community routes): rotation r makes a ramp rise toward
 * north/west/south/east for r = 0/1/2/3 and its block y is the LOW end. Uphill = face the ramp
 * along your travel direction; downhill = the same ramp turned around. Three ramps are used:
 * PlaneSlopeUp (1 cell, +1), PlaneSlopeUpLong (2 cells, +2), PlaneSlope (1 cell, +2).
 *
 * GEOMETRY (all confirmed from real exported tracks):
 *   - The grid step is 4 units. Straight / start / finish / checkpoint fill ONE cell.
 *   - A CURVE is a big piece: it fills a 2x2 block of cells and its arc has radius 6.
 *     Its block coordinate is the cell that holds its "near" face. The far face sits
 *     one cell forward and one cell sideways, so the next piece goes 1 cell forward
 *     and 2 cells sideways from where the curve started.
 *   - Rotation picks which two sides a curve opens on:
 *       rot 0: south + east   rot 1: east + north   rot 2: north + west   rot 3: west + south
 *     Entering through the near face is a RIGHT turn, through the far face a LEFT turn.
 *   - Bigger turns (the TurnLong family) follow the same pattern with radius (k + 0.5) cells: a
 *     (k + 1) x (k + 1) block with the exit one cell past the far face, at (k + 1, -k). Fitted from a few
 *     real routes; NOT confirmed in-game (see CURVE_K).
 */

const fs = require('fs');
const {
  encodeTrackDataV6, encodeTrackCodeV6, decodeTrackCodeV6, decodeTrackDataV6,
  PART_ID_TO_NAME,
} = require('./polytrack_codec.js');

const CELL = 4;
const ID = { STRAIGHT: 0, START: 5, FINISH: 6, CURVE: 36, CHECKPOINT: 75 };

// Alternate styles for start / finish / checkpoint - all single-cell, non-connecting
// markers with the same placement rule as the base ones above, just a different gate
// look. Picked randomly per-track for variety.
// Each id below has real export evidence behind it now (either sandwiched between known
// straights, confirming exact position/height, or at minimum consistent rotation/y with
// everything else in a real export - see conversation history for specifics per batch).
const START_STYLES = [5, 91, 92, 93];        // Start, StartWide, PlaneStart, PlaneStartWide
// Straight-like 1-cell pieces, assumed to share Straight's connection rule (untested on the
// exit side - this is the "add now, fix after" batch). Pillar and Tilted variants were
// pulled out after a confirmed in-game mismatch: they likely don't share the same height
// baseline as a plain Straight at the same y value (a Pillar piece probably sits on a
// support column of its own, not flush with the road the way Straight does), so mixing
// them produced a visibly disconnected block. StraightWide looked fine and stays in.
// StraightPillarBottom/Short (119, 120) line up with the straights either side, but their pillar stands ON the road, not
// under it: confirmed in-game, a car driving straight ahead crashes into it. So they are only used with --pillars.
// One road width per track: StraightWide is no longer mixed in (the narrow TurnShort curves and a wide piece don't match,
// and a hand-edit of a generated track replaced the wide pieces by plain ones). Four entries, so one random number still
// picks one entry as before and every seed keeps its road.
const STRAIGHT_STYLES = [0, 0, 0, 0];                 // Straight only
const PILLAR_STRAIGHT_STYLES = [0, 0, 119, 120];      // --pillars: Straight, Straight, StraightPillarBottom, StraightPillarShort
// TurnLong/TurnLong2/TurnLong3 do NOT share TurnShort's exact footprint - tried reusing
// its connection math as a guess and it produced gaps in real tracks (confirmed in-game).
// Back to just the one confirmed curve until the TurnLong family gets a real export test.
const CURVE_STYLES = [36];                            // TurnShort only
const FINISH_STYLES = [6];       // Finish
// The per-track checkpoint style below is only drawn to keep the random numbers (and so the road) the same as before;
// the real variant of every checkpoint is chosen from its neighbours (see checkpointIdFor). The plain "Checkpoint"
// (id 52) is used there: in the real tracks it sits next to Straight / StraightWide at the same height.
const CHECKPOINT_STYLES = [65, 75, 77];  // (draw only) CheckpointWide, PlaneCheckpoint, PlaneCheckpointWide

// Ramp pieces. Geometry measured from 9 real community routes (PlaneSlopeUp alone was also
// confirmed from your own export):
//   - rotation r makes the ramp RISE toward rot(North, r):  r0 = north, r1 = west, r2 = south, r3 = east
//   - the block's y is its LOW end; the high end is `rise` levels above it
//   - `len` = how many cells it covers; its block sits on the LOW-END cell
// To go UPHILL while travelling in direction H, face the ramp along H. To go DOWNHILL,
// face it along -H (the same piece, turned around) and put its block at the lower (exit) height.
const RAMPS = [
  { id: 33, rise: 1, len: 1 },  // PlaneSlopeUp      - 1 cell, +1 level
  { id: 145, rise: 2, len: 2 }, // PlaneSlopeUpLong  - 2 cells, +2 levels
  { id: 35, rise: 2, len: 1 },  // PlaneSlope        - 1 cell, +2 levels (steeper)
];
// Still unused: the wide/half/left-right ramp variants (13, 14, 147, 148, 17, 18, 170, 171, ...) -
// too few examples in the routes so far to trust their size.

// directions as [dx, dz]  (north = -z, east = +x)
const N = [0, -1], E = [1, 0], S = [0, 1], W = [-1, 0];
const add = (a, b) => [a[0] + b[0], a[1] + b[1]];
const scale = (a, k) => [a[0] * k, a[1] * k];
const neg = (d) => [-d[0], -d[1]];
const eq = (a, b) => a[0] === b[0] && a[1] === b[1];
const key = (d) => `${d[0]},${d[1]}`;
const turnRight = (h) => [-h[1], h[0]];
const turnLeft = (h) => [h[1], -h[0]];
// rotate a vector by r quarter turns (the same rotation the curve piece uses)
function rot(v, r) { let [x, z] = v; for (let i = 0; i < r; i++) [x, z] = [z, -x]; return [x, z]; }

// rotation for direction-aware pieces (start / finish / checkpoint), by travel heading
const HEAD_ROT = new Map([[key(N), 0], [key(W), 1], [key(S), 2], [key(E), 3]]);

// Turns are quarter circles of radius (k + 0.5) cells, k = 1..4. A turn covers a (k+1) x (k+1) block of cells,
// described here at rotation 0 and relative to its block cell. TurnShort is k = 1 (confirmed). TurnLong,
// TurnLong2, TurnLong3 are k = 2, 3, 4 - that is a PATTERN fitted to a handful of real-route examples
// (exit neighbour at (k+1, -k)), NOT yet confirmed in-game.
const CURVE_K = { 36: 1, 37: 2, 82: 3, 83: 4 };
function curveGeometry(k) {
  const cells = [];
  for (let j = 0; j <= k; j++) for (let i = 0; i <= k; i++) cells.push([i, -j]); // same order as the old 2x2 list when k = 1
  const road = []; // the road path through the block (preview only): cell + the two sides the road opens on
  for (let j = 0; j < k; j++) road.push({ c: [0, -j], f: [S, N] });
  road.push({ c: [0, -k], f: [S, E] });
  for (let i = 1; i <= k; i++) road.push({ c: [i, -k], f: [W, E] });
  return { cells, far: [k, -k], road };
}

// S-turns: the road keeps its heading and slides ONE cell sideways over f cells (f = 3 short, 4 long). Flat.
// Measured on 14 real tracks (5 of them real Full Speed tracks, where S-turns appear in every one): the
// piece after the exit sits at (-1,-3) / (1,-3) / (-1,-4) / (1,-4) from the block cell for 41 / 42 / 164 / 165,
// the piece before the entry at (0,+1), both at the same height. Footprint = 2 columns x f rows (assumed).
// NOT confirmed in-game yet.
const S_TURNS = { 41: { side: 'L', f: 3 }, 42: { side: 'R', f: 3 }, 164: { side: 'L', f: 4 }, 165: { side: 'R', f: 4 } };
const S_TURN_ALL = [41, 42, 164, 165];

// ---------------------------------------------------------------- RNG + args
function mulberry32(seed) {
  return function () {
    seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function parseArgs(argv) {
  const a = {
    seed: Math.floor(Math.random() * 1e9), pieces: 30, turn: 0.3,
    cpEvery: 6, env: 'Summer', name: 'AI Track', out: null, preview: null, tries: 40, refine: 400, ramp: 0.12, variety: false, pillars: false, startHeight: 0, jump: 0.08, style: null, scoring: DEFAULT_SCORING, curveIds: null, straightIds: null, extraStyles: null,
  };
  const given = new Set(); // flags typed on the command line - these beat a style preset
  for (let i = 2; i < argv.length; i++) {
    const k = argv[i], v = argv[i + 1];
    if (k === '--seed') { a.seed = parseInt(v, 10); i++; }
    else if (k === '--pieces') { a.pieces = parseInt(v, 10); i++; }
    else if (k === '--turn') { a.turn = parseFloat(v); i++; given.add('turn'); }
    else if (k === '--cp-every') { a.cpEvery = parseInt(v, 10); i++; given.add('cpEvery'); }
    else if (k === '--env') { a.env = v; i++; }
    else if (k === '--name') { a.name = v; i++; given.add('name'); }
    else if (k === '--out') { a.out = v; i++; }
    else if (k === '--preview') { a.preview = v; i++; }
    else if (k === '--tries') { a.tries = parseInt(v, 10); i++; given.add('tries'); }
    else if (k === '--refine') { a.refine = parseInt(v, 10); i++; given.add('refine'); }
    else if (k === '--plain') { a.tries = 1; a.refine = 0; given.add('tries'); given.add('refine'); }
    else if (k === '--ramp') { a.ramp = parseFloat(v); i++; given.add('ramp'); }
    else if (k === '--no-variety') { a.variety = false; }
    else if (k === '--variety') { a.variety = true; }
    else if (k === '--pillars') { a.pillars = true; }
    else if (k === '--start-height') { a.startHeight = parseInt(v, 10); i++; }
    else if (k === '--jump') { a.jump = parseFloat(v); i++; given.add('jump'); }
    else if (k === '--style') { a.style = v; i++; }
  }
  if (a.style) {
    const key = Object.keys(STYLES).find((k) => k === styleKey(a.style));
    if (!key) { console.error(`Unknown style "${a.style}". Choose one of: ${Object.keys(STYLES).join(', ')}`); process.exit(1); }
    const st = STYLES[key];
    a.style = key; a.styleLabel = st.label;
    for (const k of ['turn', 'ramp', 'jump', 'cpEvery']) if (!given.has(k)) a[k] = st[k];
    if (!given.has('name')) a.name = `AI ${st.label}`;
    a.scoring = Object.assign({}, DEFAULT_SCORING, st.scoring);
    if (st.tries && !given.has('tries')) a.tries = st.tries;
    if (st.refine && !given.has('refine')) a.refine = st.refine;
    if (st.curves) a.curveIds = st.curves;
    if (st.straights) a.straightIds = st.straights;
    if (st.bends || st.recipe) a.extraStyles = Object.assign({}, st.bends ? { turnTokens: ['SL', 'SR'], sturnIds: S_TURN_ALL } : {}, st.recipe ? { recipe: st.recipe } : {});
  }
  if (a.pillars && !a.straightIds) a.straightIds = PILLAR_STRAIGHT_STYLES; // a style with its own straights (Full Speed) keeps them
  if (!Number.isFinite(a.tries) || a.tries < 1) a.tries = 1;
  if (!Number.isFinite(a.refine) || a.refine < 0) a.refine = 0;
  if (!Number.isFinite(a.ramp) || a.ramp < 0) a.ramp = 0;
  if (!Number.isFinite(a.jump) || a.jump < 0) a.jump = 0;
  if (!Number.isFinite(a.startHeight) || a.startHeight < 0) a.startHeight = 0;
  if (!Number.isFinite(a.seed)) a.seed = Math.floor(Math.random() * 1e9);
  if (!Number.isFinite(a.pieces) || a.pieces < 4) a.pieces = 4;
  if (!Number.isFinite(a.turn)) a.turn = 0.3;
  if (!['Summer', 'Winter', 'Desert'].includes(a.env)) a.env = 'Summer';
  return a;
}

// ---------------------------------------------------------------- pieces
/** Work out a curve for a turn: which rotation, where its block sits, where we are afterwards. */
function planTurn(front, hIn, side, styles, rng) {
  const curveId = (styles && styles.curveIds && rng) ? styles.curveIds[Math.floor(rng() * styles.curveIds.length)] : ID.CURVE;
  const k = CURVE_K[curveId] || 1;
  const geo = curveGeometry(k);
  const hOut = side === 'R' ? turnRight(hIn) : turnLeft(hIn);
  for (let r = 0; r < 4; r++) {
    const nearFace = rot(S, r), farFace = rot(E, r);
    let origin = null;
    if (side === 'R' && eq(nearFace, neg(hIn)) && eq(farFace, hOut)) origin = front;      // enter by the near face
    if (side === 'L' && eq(farFace, neg(hIn)) && eq(nearFace, hOut)) origin = add(front, neg(rot(geo.far, r))); // enter by the far face
    if (origin) {
      const cells = geo.cells.map((c) => add(origin, rot(c, r)));
      const nextFront = add(add(front, scale(hIn, k)), scale(hOut, k + 1));
      return { kind: 'curve', id: curveId, k, rotation: r, origin, cells, nextFront, hOut, hIn, side, entryFace: side === 'R' ? 'A' : 'B', dy: 0 };
    }
  }
  throw new Error('no curve rotation found');
}

/** An S-turn: heading stays hIn, the road slides one cell to the left or right over f cells. */
function planSTurn(front, hIn, side, styles, rng) {
  const ids = ((styles && styles.sturnIds) || S_TURN_ALL).filter((id) => S_TURNS[id].side === side);
  const id = ids[Math.floor(rng() * ids.length)];
  const f = S_TURNS[id].f;
  const lat = side === 'L' ? turnLeft(hIn) : turnRight(hIn);
  const cells = [];
  for (let j = 0; j < f; j++) { const c = add(front, scale(hIn, j)); cells.push(c, add(c, lat)); }
  const nextFront = add(add(front, scale(hIn, f)), lat);
  return { kind: 'sturn', id, f, side, rotation: HEAD_ROT.get(key(hIn)), origin: front, cells, nextFront, hOut: hIn, hIn, dy: 0 };
}

function planStraight(front, hIn, styles, rng) {
  const id = (styles && styles.straightIds && rng) ? styles.straightIds[Math.floor(rng() * styles.straightIds.length)] : ID.STRAIGHT;
  return { kind: 'straight', id, rotation: hIn[1] !== 0 ? 0 : 1, origin: front, cells: [front], nextFront: add(front, hIn), hOut: hIn, hIn, dy: 0 };
}

function planRamp(front, hIn, y, ramp) {
  const len = ramp.len || 1;
  const up = ramp.rise > 0;
  const entryY = y, exitY = y + ramp.rise;
  // rotation = direction the ramp RISES toward. Going up: along our travel direction; going down: opposite.
  const rotation = HEAD_ROT.get(key(up ? hIn : neg(hIn)));
  const cells = [];
  for (let i = 0; i < len; i++) cells.push(add(front, scale(hIn, i)));
  const entryCell = cells[0], exitCell = cells[len - 1];
  // the block sits on the LOW-END cell (entry cell when going up, exit cell when going down)
  const origin = up ? entryCell : exitCell;
  return {
    kind: 'ramp', id: ramp.id, rotation, origin, cells, entryCell, exitCell,
    nextFront: add(front, scale(hIn, len)), hOut: hIn, hIn,
    y: Math.min(entryY, exitY), entryY, exitY, dy: ramp.rise, riseId: ramp.id,
  };
}

// ---------------------------------------------------------------- path search
/** A track under construction. Choices are 'S' (straight), 'L' or 'R' (turn). */
const DEFAULT_STYLES = { startId: ID.START, finishId: ID.FINISH, cpId: 75 };

function newLayout(styles, rng) {
  const { startId, finishId } = styles || DEFAULT_STYLES;
  const L = { pieces: [], owner: new Map(), front: [0, -1], h: N, finishId, styles, rng };
  // fine if it overlaps nothing and does not sit side by side with any piece other than the one it connects to
  L.fits = (cells, prevIdx) => {
    const mine = new Set(cells.map(key));
    for (const c of cells) {
      if (L.owner.has(key(c))) return false;
      for (const d of [N, E, S, W]) {
        const q = add(c, d);
        if (mine.has(key(q))) continue;
        const o = L.owner.get(key(q));
        if (o !== undefined && o !== prevIdx) return false;
      }
    }
    return true;
  };
  L.place = (p) => { const idx = L.pieces.length; L.pieces.push(p); for (const c of p.cells) L.owner.set(key(c), idx); };
  L.y = 0;
  L.sinceRamp = 99; // pieces since the last ramp event (up or down)
  L.sinceTurn = 99; // pieces since the last curve
  L.sinceJump = 99;
  L.tryAdd = (choice) => {
    let p;
    if (choice === 'S') p = planStraight(L.front, L.h, L.styles, L.rng);
    else if (choice === 'L' || choice === 'R') p = planTurn(L.front, L.h, choice, L.styles, L.rng);
    else if (choice === 'SL' || choice === 'SR') p = planSTurn(L.front, L.h, choice === 'SL' ? 'L' : 'R', L.styles, L.rng);
    else p = planRamp(L.front, L.h, L.y, choice); // choice is a ramp descriptor object
    p.hIn = L.h;
    if (p.y === undefined) p.y = L.y;
    const isRamp = p.kind === 'ramp';
    const isTurn = p.kind === 'curve' || p.kind === 'sturn';
    // keep ramps/jumps away from each other and from turns, so a hill/gap has flat ground on both sides
    if (isRamp && (L.sinceRamp < 3 || L.sinceTurn < 2 || L.sinceJump < 4)) return false;
    if (isRamp && L.y + p.dy < 0) return false; // a downhill must not take the track below ground level
    if (isTurn && (L.sinceRamp < 2 || L.sinceJump < 3)) return false;
    if (!L.fits(p.cells, L.pieces.length - 1)) return false;
    if (L.gapPending) { p.afterGap = true; p.gapCells = L.pendingGapCells; L.gapPending = false; }
    L.place(p); L.front = p.nextFront; L.h = p.hOut; L.y = L.y + (p.dy || 0);
    L.sinceRamp = isRamp ? 0 : L.sinceRamp + 1;
    L.sinceTurn = isTurn ? 0 : L.sinceTurn + 1;
    L.sinceJump = L.sinceJump + 1;
    return true;
  };
  /**
   * A jump: places an up-ramp (confirmed geometry), then skips `gapCells` cells of open
   * air (no piece placed - the car is meant to fly over this gap), then the next tryAdd()
   * call lands at the ramp's exit height, offset further out to clear the gap.
   */
  L.tryAddJump = (ramp, gapCells) => {
    const beforeFront = L.front, beforeH = L.h, beforeY = L.y;
    const beforeLen = L.pieces.length;
    if (!L.tryAdd(ramp)) return false; // places the ramp itself, normal spacing rules apply
    const rampPiece = L.pieces[L.pieces.length - 1];
    // check the gap cells themselves don't collide with anything already placed
    // the gap is the `gapCells` cells starting right after the ramp (i = 0 .. gapCells-1);
    // the landing piece then sits on the cell after those. (An earlier version checked
    // i = 1 .. gapCells, which skipped the first gap cell and wrongly included the landing.)
    let blocked = false;
    const gapList = [];
    for (let i = 0; i < gapCells; i++) {
      const cell = add(L.front, scale(L.h, i));
      gapList.push(cell);
      if (L.owner.has(key(cell))) { blocked = true; break; }
    }
    if (blocked) { // undo the ramp placement, this jump doesn't fit here
      for (const c of rampPiece.cells) L.owner.delete(key(c));
      L.pieces.length = beforeLen; L.front = beforeFront; L.h = beforeH; L.y = beforeY;
      return false;
    }
    L.front = add(L.front, scale(L.h, gapCells));
    L.gapPending = true;
    L.pendingGapCells = gapList;
    L.sinceJump = 0;
    return true;
  };
  // snapshot/restore: lets a multi-piece shape be tried and undone if any part of it doesn't fit
  L.snapshot = () => ({ n: L.pieces.length, front: L.front, h: L.h, y: L.y, sinceRamp: L.sinceRamp, sinceTurn: L.sinceTurn, sinceJump: L.sinceJump, gapPending: L.gapPending, pendingGapCells: L.pendingGapCells });
  L.restore = (sn) => {
    for (let i = L.pieces.length - 1; i >= sn.n; i--) for (const c of L.pieces[i].cells) L.owner.delete(key(c));
    L.pieces.length = sn.n; L.front = sn.front; L.h = sn.h; L.y = sn.y; L.sinceRamp = sn.sinceRamp; L.sinceTurn = sn.sinceTurn;
    L.sinceJump = sn.sinceJump; L.gapPending = sn.gapPending; L.pendingGapCells = sn.pendingGapCells;
  };
  L.finish = () => {
    const fin = { kind: 'finish', id: L.finishId, rotation: HEAD_ROT.get(key(L.h)), origin: L.front, cells: [L.front], hIn: L.h, hOut: L.h, nextFront: add(L.front, L.h), y: L.y, dy: 0 };
    if (!L.fits(fin.cells, L.pieces.length - 1)) return false;
    L.place(fin);
    return true;
  };
  // start piece at the origin, facing north
  // Elevated start: the start and the whole track simply begin at this height - no climb
  // needed since there's no change happening yet. Random ramps later in the track (via
  // --ramp) can still raise it further from here.
  const startHeight = (styles && styles.startHeight) || 0;
  L.place({ kind: 'start', id: startId, rotation: HEAD_ROT.get(key(N)), origin: [0, 0], cells: [[0, 0]], hIn: N, hOut: N, nextFront: [0, -1], y: startHeight, dy: 0 });
  L.front = [0, -1]; L.h = N; L.y = startHeight;
  return L;
}

/** Lay a track out from a list of choices. Returns null if it does not fit. */
function build(choices, styles) {
  const L = newLayout(styles, mulberry32(1)); // fixed rng: style re-picks during refine stay stable per-cell
  for (const c of choices) {
    const ok = (c && c.jump) ? L.tryAddJump(c.ramp, c.gap) : L.tryAdd(c);
    if (!ok) return null;
  }
  if (!L.finish()) return null;
  // fits() during construction only checks cells don't improperly overlap - it's looser
  // than the full geometric port-alignment check in verify(). A jump's gap can produce an
  // arrangement that passes the loose check but fails the strict one, so run the real
  // check here too and reject the candidate rather than letting a bad one through.
  try { verify(L.pieces); } catch (e) { return null; }
  return L.pieces;
}

function isTurnToken(c) { return c === 'S' || c === 'L' || c === 'R' || c === 'SL' || c === 'SR'; }

// ---------------------------------------------------------------- named shapes
// Recognisable pieces of track, as choice lists (S straight, L/R 90-degree turn, SL/SR S-bend, U/D ramp up/down,
// J jump). A style's "recipe" says which shapes it likes, how often, and which one is its signature finale.
const rep = (t, n) => Array(n).fill(t);
const between = (r, lo, hi) => lo + Math.floor(r() * (hi - lo + 1));
const SHAPES = {
  hairpin: (r) => ['L', ...rep('S', between(r, 1, 2)), 'L'],                                   // U-turn
  double: () => ['L', 'L'],                                                                    // tight double turn
  chicane: (r) => ['L', ...rep('S', between(r, 0, 2)), 'R'],                                   // quick left-right
  esses: (r) => { const t = ['L', ...rep('S', between(r, 0, 2)), 'R', ...rep('S', between(r, 0, 2)), 'L']; if (r() < 0.35) t.push(...rep('S', between(r, 0, 2)), 'R'); return t; }, // left-right-left(-right)
  brake: (r) => [...rep('S', between(r, 4, 7)), 'L'],                                          // long straight into a corner
  sweeper: (r) => ['SL', ...rep('S', between(r, 0, 2)), 'SL'],                                 // two S-bends the same way (bigger slide)
  weave: (r) => { const t = ['SL', ...rep('S', between(r, 0, 2)), 'SR', ...rep('S', between(r, 0, 2)), 'SL']; if (r() < 0.35) t.push(...rep('S', between(r, 0, 2)), 'SR'); return t; }, // S-bends left-right-left(-right)
  bend: () => ['SL'],                                                                          // a single S-bend
  crest: (r) => ['U', ...rep('S', between(r, 1, 2)), 'D'],                                     // up and over a hill
  launch: (r) => [...rep('S', between(r, 1, 3)), 'J'],                                         // run-up and a jump
};
const MIRROR = { L: 'R', R: 'L', SL: 'SR', SR: 'SL' };
function resolveToken(t) {
  if (t === 'U') return { ...RAMPS[0] };
  if (t === 'D') return { ...RAMPS[0], rise: -RAMPS[0].rise };
  if (t === 'J') return { jump: true, ramp: { ...RAMPS[0] }, gap: 1 };
  return t;
}
/** A track's own "theme": a random subset of the style's shapes, each with a random emphasis, a random tempo and a favourite finale. */
function pickTheme(rng, recipe) {
  const pool = Object.keys(recipe.motifs), chosen = {};
  const want = Math.min(pool.length, 3 + (rng() < 0.4 ? 1 : 0));
  while (Object.keys(chosen).length < want) {
    let tot = 0; for (const k of pool) tot += recipe.motifs[k];
    let r = rng() * tot, pick = pool[pool.length - 1];
    for (const k of pool) { r -= recipe.motifs[k]; if (r <= 0) { pick = k; break; } }
    chosen[pick] = recipe.motifs[pick] * (0.4 + rng() * 1.6);
    pool.splice(pool.indexOf(pick), 1);
  }
  const keys = Object.keys(chosen), fin = recipe.finale;
  return { motifs: chosen, tempo: 0.7 + rng() * 0.6, finaleName: fin && chosen[fin.name] && rng() < 0.5 ? fin.name : keys[Math.floor(rng() * keys.length)] };
}
function pickShape(rng, recipe, theme, i, n) {
  const fin = recipe.finale;
  if (fin && i >= n * (1 - fin.fraction) && rng() < fin.p) return theme.finaleName;
  const names = Object.keys(theme.motifs); let tot = 0;
  for (const k of names) tot += theme.motifs[k];
  let r = rng() * tot;
  for (const k of names) { r -= theme.motifs[k]; if (r <= 0) return k; }
  return names[names.length - 1];
}

/** Find the named shapes in a finished track (used for scoring variety, and shown in the summary). */
function detectShapes(pieces) {
  const ev = [];
  for (const p of pieces.slice(1, -1)) {
    if (p.kind === 'curve') ev.push({ t: 'c', side: p.side }); else if (p.kind === 'sturn') ev.push({ t: 's', side: p.side });
    else if (p.kind === 'ramp') ev.push({ t: p.dy > 0 ? 'u' : 'd' }); else ev.push({ t: 'S' });
    if (p.afterGap) { for (let i = ev.length - 2; i >= 0; i--) if (ev[i].t === 'u') { ev[i].t = 'j'; break; } }
  }
  const out = [], turns = []; let since = 0;
  ev.forEach((e, i) => { if (e.t === 'c' || e.t === 's') { turns.push({ ...e, gap: since, pos: i }); since = 0; } else since++; });
  for (let i = 0; i < turns.length; i++) {
    const a = turns[i];
    if (a.t === 'c' && a.gap >= 4) out.push({ n: 'brake', pos: a.pos });
    const b = turns[i + 1]; if (!b) continue;
    if (a.t === 'c' && b.t === 'c') {
      if (b.gap === 0 && a.side === b.side) out.push({ n: 'double', pos: a.pos });
      else if (b.gap <= 2) { const c = turns[i + 2]; if (c && c.t === 'c' && c.gap <= 2 && c.side === a.side && b.side !== a.side) out.push({ n: 'esses', pos: a.pos }); else out.push({ n: a.side === b.side ? 'hairpin' : 'chicane', pos: a.pos }); }
    }
    if (a.t === 's' && b.t === 's' && b.gap <= 2) { const c = turns[i + 2]; if (a.side !== b.side && c && c.t === 's' && c.gap <= 2 && c.side === a.side) out.push({ n: 'weave', pos: a.pos }); else if (a.side === b.side) out.push({ n: 'sweeper', pos: a.pos }); }
    if (a.t === 's' && (!turns[i - 1] || turns[i - 1].t !== 's' || a.gap > 1) && b.gap > 1) out.push({ n: 'bend', pos: a.pos });
  }
  const lastT = turns[turns.length - 1];
  if (lastT && lastT.t === 's' && !out.some((m) => m.pos >= lastT.pos - 4)) out.push({ n: 'bend', pos: lastT.pos });
  for (let i = 0; i < ev.length; i++) {
    if (ev[i].t === 'j') out.push({ n: 'launch', pos: i });
    if (ev[i].t === 'u') for (let j = i + 1; j <= i + 4 && j < ev.length; j++) if (ev[j].t === 'd') { out.push({ n: 'crest', pos: i }); break; }
  }
  return out.sort((x, y) => x.pos - y.pos);
}

/** One random valid list of choices. */
function randomChoices(rng, n, turnProb, rampProb, styles, jumpProb) {
  const recipe = styles && styles.recipe;
  for (let attempt = 0; attempt < 30000; attempt++) {
    const L = newLayout(styles, rng);
    const choices = [];
    let ok = true;
    const theme = recipe ? pickTheme(rng, recipe) : null;
    for (let i = 0; i < n - 2 && ok; i++) {
      // a style with a recipe sometimes lays down a whole named shape here (after an easy intro, more often near the end)
      if (recipe && i >= (recipe.intro || 0)) {
        const fin = recipe.finale, inFinale = fin && i >= n * (1 - fin.fraction);
        const pS = recipe.pShape * theme.tempo;
        if (rng() < (inFinale ? Math.min(0.9, pS * 1.6) : pS)) {
          const name = pickShape(rng, recipe, theme, i, n), mirror = rng() < 0.5;
          const toks = SHAPES[name](rng).map((t) => resolveToken(mirror && MIRROR[t] ? MIRROR[t] : t));
          if (i + toks.length <= n - 2) {
            const snap = L.snapshot(); let good = true;
            for (const t of toks) { const okT = (t && t.jump) ? L.tryAddJump(t.ramp, t.gap) : L.tryAdd(t); if (!okT) { good = false; break; } }
            if (good) { choices.push(...toks); i += toks.length - 1; continue; }
            L.restore(snap); // some part didn't fit: undo it and fall through to a normal single step
          }
        }
      }
      const tt = (styles && styles.turnTokens) || ['L', 'R']; // S-bend styles draw 'SL'/'SR' instead of 90-degree turns
      const turns = rng() < 0.5 ? [tt[0], tt[1]] : [tt[1], tt[0]];
      let order = rng() < turnProb ? [...turns, 'S'] : ['S', ...turns];
      // Ramps can go uphill or downhill. Downhill = the same ramp turned around (see RAMPS above).
      if (rampProb > 0 && rng() < rampProb) {
        const base = RAMPS[Math.floor(rng() * RAMPS.length)];
        const up = base, down = { ...base, rise: -base.rise };
        order = rng() < 0.5 ? [up, down, ...order] : [down, up, ...order];
      }
      // A jump: takes priority over everything else this step if it fits, since it's a
      // multi-piece move (ramp + gap) that needs to happen before the normal options.
      if (jumpProb > 0 && rng() < jumpProb) {
        const up = RAMPS[Math.floor(rng() * RAMPS.length)];
        const gap = 1 + Math.floor(rng() * 2); // 1 or 2 cells of open air
        if (L.tryAddJump(up, gap)) { choices.push({ jump: true, ramp: up, gap }); continue; }
      }
      ok = false;
      for (const o of order) if (L.tryAdd(o)) { choices.push(o); ok = true; break; }
    }
    if (ok && L.finish()) return choices;
  }
  throw new Error('could not build a track - try fewer pieces, a lower --turn, --ramp, or --jump value');
}

// ---------------------------------------------------------------- styles
/**
 * Scoring knobs. These defaults reproduce the original scoring exactly, so a track generated
 * without --style is unchanged. A style overrides some of them.
 */
const DEFAULT_SCORING = {
  runLimit: 5, runPenalty: 1.5,          // straight runs longer than runLimit are penalised
  ratioLo: 0.25, ratioHi: 0.5,           // wanted share of curves among road pieces
  loWeight: 40, hiWeight: 20,            // penalty per unit below ratioLo / above ratioHi
  balanceSlack: 2, balanceWeight: 4,     // allowed |right turns - left turns| before penalising
  altCap: 8, same3Weight: 3,             // reward for left/right alternation (capped); penalty for 3 same turns in a row
  rampReward: 0, rampCap: 0,             // reward per ramp (up to rampCap)
  jumpReward: 0, jumpCap: 0,             // reward per jump (up to jumpCap)
  curveGapMin: 0, curveGapWeight: 0,     // wanted straight pieces between two curves (back-to-back turns force braking)
  curveTarget: null, curveTargetWeight: 0, // wanted exact number of curves (null = no target)
  firstCurveMax: null, firstCurveWeight: 0, // the first curve should sit at piece index <= firstCurveMax (null = no limit)
  downBeforeCurveWeight: 0,              // penalty per downhill ramp placed before the first curve (downhill adds speed)
  bendsPerPiece: null, bendWeight: 0, bendBalanceWeight: 0, // wanted S-turns per piece (null = no target), penalty per miss / per left-right imbalance
  shapeVarietyReward: 0, shapeVarietyCap: 0, shapeRepeatPenalty: 0, // reward per DIFFERENT named shape (up to the cap), penalty per shape repeated back to back
};

/**
 * Presets for the PolyTrack "Map Types Guide" spectrum (most turns/braking -> least).
 * Only the tight TurnShort curve is available so far, so:
 *   - Technical / Speed Tech use lots of those tight turns.
 *   - Fake Speed has just a few, and they may come close together (each one needs drifting or braking).
 *   - Full Speed must be drivable holding the accelerator the whole way. No 90-degree turn works (a TurnShort
 *     forces a drift; a second TurnLong3 a few pieces after the first was also too fast in a real test). The real
 *     Full Speed tracks (5 examples) use S-TURNS in every one: the road keeps its heading and slides one cell
 *     sideways, a slight turn. So this style is FLAT straight road with S-turns (about one per 6 pieces): no
 *     90-degree turns, no jumps and no ramps (a ramp makes you brake). The S-turn geometry is measured from real tracks but not yet confirmed in-game.
 * "Inversions" (Speed Tech) need wall-ride/loop pieces, which the generator doesn't use yet.
 * --ramp, --jump, --cp-every and --name given on the command line replace the preset's value.
 * --turn only changes how curvy the first random drafts are: the style's scoring still picks the drafts
 * that fit the style, so --turn nudges the result rather than overriding it.
 */
const STYLES = {
  technical: { label: 'Technical', turn: 0.62, ramp: 0.04, jump: 0.0, cpEvery: 4,
    recipe: { pShape: 0.5, intro: 2, motifs: { hairpin: 3, double: 2, chicane: 3, esses: 2 }, finale: { name: 'double', fraction: 0.25, p: 0.5 } },
    scoring: { runLimit: 2, runPenalty: 2.0, ratioLo: 0.6, ratioHi: 0.9, loWeight: 50, hiWeight: 15, balanceSlack: 4, balanceWeight: 2, altCap: 12, same3Weight: 0.5,
      shapeVarietyReward: 4, shapeVarietyCap: 4, shapeRepeatPenalty: 4 } },
  speedtech: { label: 'Speed Tech', turn: 0.47, ramp: 0.10, jump: 0.04, cpEvery: 5,
    recipe: { pShape: 0.4, intro: 3, motifs: { brake: 3, esses: 2, chicane: 2, crest: 2, hairpin: 1 }, finale: { name: 'esses', fraction: 0.25, p: 0.4 } },
    scoring: { runLimit: 4, ratioLo: 0.42, ratioHi: 0.68, balanceSlack: 3, balanceWeight: 3, altCap: 10, same3Weight: 2, rampReward: 0.5, rampCap: 4,
      shapeVarietyReward: 4, shapeVarietyCap: 5, shapeRepeatPenalty: 3 } },
  speedfun: { label: 'Speed Fun', turn: 0.3, ramp: 0.12, jump: 0.08, cpEvery: 6,
    recipe: { pShape: 0.4, intro: 3, motifs: { chicane: 2, crest: 2, launch: 2, hairpin: 1, brake: 1, esses: 1 }, finale: { name: 'launch', fraction: 0.2, p: 0.5 } },
    scoring: { shapeVarietyReward: 4, shapeVarietyCap: 5, shapeRepeatPenalty: 3 } },
  fakespeed: { label: 'Fake Speed', turn: 0.12, ramp: 0.20, jump: 0.12, cpEvery: 8,
    recipe: { pShape: 0.3, intro: 4, motifs: { brake: 4, crest: 1, launch: 1, hairpin: 1 }, finale: { name: 'brake', fraction: 0.25, p: 0.5 } },
    scoring: { runLimit: 9, runPenalty: 1.0, ratioLo: 0.08, ratioHi: 0.22, loWeight: 30, hiWeight: 40, altCap: 4, rampReward: 1, rampCap: 6, jumpReward: 1.5, jumpCap: 3,
      shapeVarietyReward: 3, shapeVarietyCap: 3, shapeRepeatPenalty: 3 } },
  fullspeed: { label: 'Full Speed', turn: 0.3, ramp: 0, jump: 0, cpEvery: 8, straights: [0], bends: true, tries: 80, refine: 800,
    recipe: { pShape: 0.5, intro: 3, motifs: { weave: 3, sweeper: 3, bend: 2 }, finale: { name: 'weave', fraction: 0.25, p: 0.5 } },
    scoring: { runLimit: 999, ratioLo: 0, ratioHi: 1, loWeight: 0, hiWeight: 0, altCap: 0, same3Weight: 0, balanceWeight: 0,
      bendsPerPiece: 0.15, bendWeight: 12, bendBalanceWeight: 2, rampReward: 0, rampCap: 0, jumpReward: 0, jumpCap: 0,
      shapeVarietyReward: 4, shapeVarietyCap: 3, shapeRepeatPenalty: 3 } },
};
const styleKey = (x) => String(x).toLowerCase().replace(/[^a-z]/g, '');

// ---------------------------------------------------------------- the "eye": scoring a track
/** Higher is better. What "better" means depends on the scoring config (see STYLES). */
function score(pieces, cfg) {
  cfg = cfg || DEFAULT_SCORING;
  const road = pieces.slice(1, -1);
  let s = 0;

  // long straight stretches are boring (how long is "long" depends on the style)
  let run = 0;
  const flush = () => { if (run > cfg.runLimit) s -= cfg.runPenalty * Math.pow(run - cfg.runLimit, 1.5); run = 0; };
  for (const p of road) { if (p.kind === 'curve') flush(); else run++; }
  flush();

  // the share of the road that is curves should land in the wanted range
  const curves = road.filter((p) => p.kind === 'curve');
  const ratio = curves.length / Math.max(1, road.length);
  s -= cfg.loWeight * Math.max(0, cfg.ratioLo - ratio) + cfg.hiWeight * Math.max(0, ratio - cfg.ratioHi);

  // balance left and right so the track does not just circle
  const signs = curves.map((p) => p.side);
  const nR = signs.filter((x) => x === 'R').length, nL = signs.length - nR;
  s -= cfg.balanceWeight * Math.max(0, Math.abs(nR - nL) - cfg.balanceSlack);

  // reward chicanes (left-right-left), punish three same turns in a row
  let alt = 0, same3 = 0;
  for (let i = 1; i < signs.length; i++) if (signs[i] !== signs[i - 1]) alt++;
  for (let i = 2; i < signs.length; i++) if (signs[i] === signs[i - 1] && signs[i] === signs[i - 2]) same3++;
  s += Math.min(alt, cfg.altCap) - cfg.same3Weight * same3;

  // turns that follow each other too closely (chicanes, hairpins) force braking
  let sinceCurve = Infinity, gapDeficit = 0;
  for (const p of road) {
    if (p.kind === 'curve') { if (sinceCurve < cfg.curveGapMin) gapDeficit += cfg.curveGapMin - sinceCurve; sinceCurve = 0; }
    else sinceCurve++;
  }
  s -= cfg.curveGapWeight * gapDeficit;

  // an exact number of curves, and/or the first one early (the car is still slow near the start)
  if (cfg.curveTarget !== null) s -= cfg.curveTargetWeight * Math.abs(curves.length - cfg.curveTarget);
  if (cfg.firstCurveMax !== null && curves.length) {
    const firstIdx = pieces.findIndex((p) => p.kind === 'curve');
    if (firstIdx > cfg.firstCurveMax) s -= cfg.firstCurveWeight * (firstIdx - cfg.firstCurveMax);
  }

  // downhill before the first turn adds speed going into it
  if (cfg.downBeforeCurveWeight) {
    const firstIdx = pieces.findIndex((p) => p.kind === 'curve');
    const limit = firstIdx === -1 ? pieces.length : firstIdx;
    const downs = pieces.slice(0, limit).filter((p) => p.kind === 'ramp' && p.dy < 0).length;
    s -= cfg.downBeforeCurveWeight * downs;
  }

  // S-turns: a wanted amount, spread evenly between left and right so the track doesn't wander off sideways
  if (cfg.bendsPerPiece !== null) {
    const bends = road.filter((p) => p.kind === 'sturn');
    s -= cfg.bendWeight * Math.abs(bends.length - Math.round(cfg.bendsPerPiece * pieces.length));
    const bl = bends.filter((p) => p.side === 'L').length;
    s -= cfg.bendBalanceWeight * Math.max(0, Math.abs(bl - (bends.length - bl)) - 1);
  }

  // variety: reward different recognisable shapes, punish the same one over and over
  if (cfg.shapeVarietyReward || cfg.shapeRepeatPenalty) {
    const names = detectShapes(pieces).map((m) => m.n);
    s += cfg.shapeVarietyReward * Math.min(new Set(names).size, cfg.shapeVarietyCap);
    let rep = 0; for (let i = 1; i < names.length; i++) if (names[i] === names[i - 1]) rep++;
    s -= cfg.shapeRepeatPenalty * rep;
  }

  // hills and jumps can be rewarded too (used by the fast styles)
  const nRamps = road.filter((p) => p.kind === 'ramp').length;
  const nJumps = road.filter((p) => p.afterGap).length;
  s += cfg.rampReward * Math.min(nRamps, cfg.rampCap) + cfg.jumpReward * Math.min(nJumps, cfg.jumpCap);

  // finish should not be right next to the start
  const a = pieces[0].origin, b = pieces[pieces.length - 1].origin;
  s += Math.min(Math.abs(a[0] - b[0]) + Math.abs(a[1] - b[1]), pieces.length / 3) * 0.5;
  return s;
}

/** Change 1-3 random choices. */
function mutate(rng, choices, hillsToo, alphabet) {
  const c = choices.slice();
  // hillsToo (only styles with a curve-count target): the search may also drop a ramp/jump, because the
  // spacing rule keeps turns away from hills and a hill can leave no legal spot for a wanted early turn
  const idx = c.map((x, i) => i).filter((i) => isTurnToken(c[i]) || (hillsToo && c[i] && typeof c[i] === 'object'));
  if (idx.length === 0) return c;
  const k = Math.min(idx.length, 1 + Math.floor(rng() * 3));
  for (let i = 0; i < k; i++) {
    const j = idx[Math.floor(rng() * idx.length)];
    if (typeof c[j] === 'object') { c[j] = 'S'; continue; }
    const opts = (alphabet || ['S', 'L', 'R']).filter((x) => x !== c[j]);
    c[j] = opts[Math.floor(rng() * 2)];
  }
  return c;
}

/**
 * Draw `tries` random tracks and keep the best, then keep tweaking it:
 * every change that makes the track score higher is kept, the rest are thrown away.
 */
function smartTrack(rng, n, turnProb, tries, refine, rampProb, useVariety, startHeight, jumpProb, scoringCfg, curveIds, straightIds, extraStyles) {
  const styles = {
    startId: START_STYLES[Math.floor(rng() * START_STYLES.length)],
    finishId: FINISH_STYLES[Math.floor(rng() * FINISH_STYLES.length)],
    cpId: CHECKPOINT_STYLES[Math.floor(rng() * CHECKPOINT_STYLES.length)],
    straightIds: straightIds || STRAIGHT_STYLES,
    curveIds: curveIds || CURVE_STYLES,
    startHeight,
  };
  Object.assign(styles, extraStyles || {}); // S-bend styles add turnTokens / sturnIds here
  let best = null, firstScore = null, t = 0, attempts = 0;
  // randomChoices() only checks the loose cell-overlap rule as it builds, not the strict
  // port-alignment check build() now also runs - so a choices array it hands back can
  // still fail build() (most likely a jump gap landing wrong). Skip and redraw rather than
  // let a null reach score(), but cap attempts so a truly impossible request still errors
  // out instead of spinning forever.
  while (t < Math.max(1, tries) && attempts < Math.max(1, tries) * 20) {
    attempts++;
    const choices = randomChoices(rng, n, turnProb, rampProb, styles, jumpProb);
    const pieces = build(choices, styles);
    if (!pieces) continue;
    const s = score(pieces, scoringCfg);
    if (t === 0) firstScore = s;
    if (!best || s > best.s) best = { choices, pieces, s };
    t++;
  }
  if (!best) throw new Error('could not build a valid track after many attempts - try a lower --jump value');
  let changes = 0;
  for (let i = 0; i < refine; i++) {
    const c = mutate(rng, best.choices, !!(scoringCfg && (scoringCfg.curveTarget !== null || scoringCfg.bendsPerPiece !== null)), styles.turnTokens ? ['S', ...styles.turnTokens] : undefined);
    const p = build(c, styles);
    if (!p) continue;
    const s = score(p, scoringCfg);
    if (s > best.s) { best = { choices: c, pieces: p, s }; changes++; }
  }
  addCheckpoints(best.pieces, build.cpEvery || 6, styles.cpId);
  best.pieces[0].id = startIdFor(best.pieces[1]); // the start matches the road it leads onto, like the checkpoints do
  return { pieces: best.pieces, score: best.s, firstScore, changes };
}

/** Turn some straights into checkpoints. */
// A piece "has sides" when its official name doesn't start with "Plane" (the Plane* pieces are the flat ones with no
// side walls). Every road piece the generator uses has sides - the checkpoint and the start included. Only the ramps (and so
// the take-off of a jump) are flat.
function hasSides(p) { const nm = p && PART_ID_TO_NAME[p.id]; return !!nm && !nm.startsWith('Plane'); }
function isWidePiece(p) { const nm = p && PART_ID_TO_NAME[p.id]; return !!nm && nm.includes('Wide'); }
/** Checkpoint variant: ALWAYS with sides, like the start (Checkpoint, or CheckpointWide next to a wide piece). Never the flat PlaneCheckpoint. */
function checkpointIdFor(before, after) {
  return isWidePiece(before) || isWidePiece(after) ? 65 : 52; // CheckpointWide / Checkpoint
}

/** Start variant: ALWAYS with sides (Start), even before a ramp. Never the flat PlaneStart. */
function startIdFor() { return 5; }

function addCheckpoints(pieces, cpEvery, cpId) { // cpId (the old per-track random style) is no longer used: the neighbours decide
  let since = 0, count = 0;
  for (let i = 1; i < pieces.length - 2; i++) {
    since++;
    const p = pieces[i];
    if (p.kind === 'straight' && since >= cpEvery) {
      p.kind = 'checkpoint'; p.rotation = HEAD_ROT.get(key(p.hIn)); p.cpOrder = count++;
      since = 0;
    }
  }
  for (let i = 1; i < pieces.length - 1; i++) if (pieces[i].kind === 'checkpoint') pieces[i].id = checkpointIdFor(pieces[i - 1], pieces[i + 1]);
}

// ---------------------------------------------------------------- self-check
/**
 * Independent geometry check in real world units: the exit port of every piece must land
 * exactly on the entry port of the next one, pointing at it, and no two pieces may share a cell.
 */
function ports(p) {
  const c = scale(p.origin, CELL);
  if (p.kind === 'sturn') { // heading unchanged, flat; the exit face touches the cell at nextFront
    const h = p.hIn;
    return {
      entry: { at: add(c, scale(h, -2)), out: neg(h), y: p.y },
      exit: { at: add(scale(p.nextFront, CELL), scale(h, -2)), out: h, y: p.y },
    };
  }
  if (p.kind !== 'curve') {
    const h = p.hIn || p.hOut;
    const ce = scale(p.entryCell || p.origin, CELL), cx = scale(p.exitCell || p.origin, CELL);
    return {
      entry: { at: add(ce, scale(h, -2)), out: neg(h), y: p.entryY !== undefined ? p.entryY : p.y },
      exit: { at: add(cx, scale(h, 2)), out: h, y: p.exitY !== undefined ? p.exitY : p.y + (p.dy || 0) },
    };
  }
  const A = { at: add(c, rot([0, 2], p.rotation)), out: rot(S, p.rotation), y: p.y };
  const kk = p.k || 1;
  const B = { at: add(c, rot([4 * kk + 2, -4 * kk], p.rotation)), out: rot(E, p.rotation), y: p.y };
  return p.entryFace === 'A' ? { entry: A, exit: B } : { entry: B, exit: A };
}

function verify(pieces) {
  const seen = new Set();
  for (const p of pieces) for (const c of p.cells) { if (seen.has(key(c))) throw new Error('overlap'); seen.add(key(c)); }
  for (let i = 0; i < pieces.length - 1; i++) {
    const a = ports(pieces[i]).exit, b = ports(pieces[i + 1]).entry;
    if (pieces[i + 1].afterGap) {
      // intentional jump gap: the landing piece doesn't need to be flush against the
      // takeoff ramp, but it must still face the same direction and land at the same
      // height the ramp left you at, or the jump wouldn't be physically coherent.
      if (!eq(a.out, neg(b.out))) throw new Error(`jump landing after piece ${i} faces the wrong way`);
      if (a.y !== b.y) throw new Error(`jump landing after piece ${i} is at the wrong height`);
      continue;
    }
    if (!eq(a.at, b.at) || !eq(a.out, neg(b.out))) throw new Error(`pieces ${i} and ${i + 1} do not connect`);
    if (a.y !== b.y) throw new Error(`pieces ${i} and ${i + 1} do not line up in height`);
  }
}

// ---------------------------------------------------------------- preview
function faceChar(f) {
  const has = (d) => f.some((x) => eq(x, d));
  if (has(N) && has(S)) return '│';
  if (has(E) && has(W)) return '─';
  if (has(S) && has(E)) return '┌';
  if (has(S) && has(W)) return '┐';
  if (has(N) && has(E)) return '└';
  return '┘';
}

function preview(pieces) {
  const at = new Map();
  for (const p of pieces) {
    if (p.kind === 'curve') {
      for (const seg of curveGeometry(p.k || 1).road) {
        const c = add(p.origin, rot(seg.c, p.rotation));
        at.set(key(c), faceChar(seg.f.map((d) => rot(d, p.rotation))));
      }
    } else if (p.kind === 'sturn') {
      for (const c of p.cells) at.set(key(c), '~');
    } else {
      const ch = p.kind === 'start' ? 'S' : p.kind === 'finish' ? 'F' : p.kind === 'checkpoint' ? 'C'
        : p.kind === 'ramp' ? (p.dy > 0 ? '^' : 'v') : (p.rotation === 0 ? '│' : '─'); // ^ uphill, v downhill - only tracks that have hills show them
      if (p.kind === 'ramp') for (const c of p.cells) at.set(key(c), ch); else at.set(key(p.origin), ch);
    }
  }
  const cells = [...at.keys()].map((k) => k.split(',').map(Number));
  const minX = Math.min(...cells.map((c) => c[0])), maxX = Math.max(...cells.map((c) => c[0]));
  const minZ = Math.min(...cells.map((c) => c[1])), maxZ = Math.max(...cells.map((c) => c[1]));
  const rows = [];
  for (let z = minZ; z <= maxZ; z++) {
    let row = '';
    for (let x = minX; x <= maxX; x++) row += at.get(`${x},${z}`) || ' ';
    rows.push(row);
  }
  return rows.join('\n');
}

// ---------------------------------------------------------------- encode
function toTrackCode(pieces, args) {
  const minX = Math.min(...pieces.map((p) => p.origin[0]));
  const minZ = Math.min(...pieces.map((p) => p.origin[1]));
  // a "down" ramp can dip below the starting height - shift everything up so the
  // lowest point sits at y=0. Without this, negative y wraps to a huge unsigned byte
  // (e.g. -1 becomes 255) and the piece renders sky-high instead of underground.
  // Only shift DOWN when something actually dips negative (that's the bug this guards
  // against - a negative height wraps to a huge unsigned byte). Never shift a track that's
  // already non-negative - that would erase an intentional elevated start with no other
  // height variation to anchor against (exactly what happened before this fix).
  const minY = Math.min(0, ...pieces.map((p) => p.y || 0));
  const groups = new Map();
  let maxCoord = 0;
  for (const p of pieces) {
    const x = (p.origin[0] - minX) * CELL, z = (p.origin[1] - minZ) * CELL, y = (p.y || 0) - minY;
    maxCoord = Math.max(maxCoord, x, z, y);
    const block = { x, y, z, rotation: p.rotation, dir: 'YPos', color: 0 };
    if (p.kind === 'start') block.startOrder = 0;
    if (p.kind === 'checkpoint') block.cpOrder = p.cpOrder;
    if (!groups.has(p.id)) groups.set(p.id, []);
    groups.get(p.id).push(block);
  }
  const bytes = maxCoord <= 255 ? 1 : 2;
  const parts = [...groups.entries()].map(([id, blocks]) => ({ id, amount: blocks.length, blocks }));
  const trackData = encodeTrackDataV6({
    env: args.env, sunDir: 127, minX: 0, minY: 0, minZ: 0,
    dataBytes: bytes | (bytes << 2) | (bytes << 4), parts,
  });
  return encodeTrackCodeV6({ name: args.name, author: null, lastModified: null, trackData });
}

// ---------------------------------------------------------------- main
function main() {
  const args = parseArgs(process.argv);
  // NOTE: --variety currently has nothing unverified left to opt into - every style list
  // above is locked to single confirmed ids after real in-game breaks. The flag is kept
  // as a no-op rather than removed, so it doesn't error out for anyone already using it.
  const rng = mulberry32(args.seed);
  smartTrack.cpEvery = args.cpEvery; // read by smartTrack's internal addCheckpoints call
  build.cpEvery = args.cpEvery;
  const smart = smartTrack(rng, args.pieces, args.turn, args.tries, args.refine, args.ramp, args.variety, args.startHeight, args.jump, args.scoring, args.curveIds, args.straightIds, args.extraStyles);
  const pieces = smart.pieces;
  verify(pieces);

  const code = toTrackCode(pieces, args);
  const back = decodeTrackDataV6(decodeTrackCodeV6(code).trackData);
  if (back.parts.reduce((s, p) => s + p.amount, 0) !== pieces.length) throw new Error('round-trip mismatch');

  const map = preview(pieces);
  const cps = pieces.filter((p) => p.kind === 'checkpoint').length;
  const curves = pieces.filter((p) => p.kind === 'curve').length;
  const ramps = pieces.filter((p) => p.kind === 'ramp').length;
  const jumps = pieces.filter((p) => p.afterGap).length;
  const bends = pieces.filter((p) => p.kind === 'sturn').length;
  const turnsL = pieces.filter((p) => p.kind === 'curve' && p.side === 'L').length, turnsR = pieces.filter((p) => p.kind === 'curve' && p.side === 'R').length;
  let minGap = null, gapRun = null;
  for (const p of pieces.slice(1, -1)) { if (p.kind === 'curve') { if (gapRun !== null) minGap = minGap === null ? gapRun : Math.min(minGap, gapRun); gapRun = 0; } else if (gapRun !== null) gapRun++; }
  let longestRun = 0, curRun = 0;
  for (const p of pieces.slice(1, -1)) { if (p.kind === 'curve') curRun = 0; else longestRun = Math.max(longestRun, ++curRun); }
  console.log(map);
  console.log(`\nseed ${args.seed} | ${pieces.length} pieces (${curves} curves, ${ramps} ramps, ${jumps} jumps) | ${cps} checkpoints | ${turnsL} left / ${turnsR} right turns${bends ? ' | ' + bends + ' S-bends' : ''} | shapes: ${[...new Set(detectShapes(pieces).map((m) => m.n))].join(', ') || 'none'} | longest straight run ${longestRun}${minGap !== null ? ' | closest curves ' + minGap + ' apart' : ''}${args.styleLabel ? ' | style ' + args.styleLabel : ''} | finish placed | geometry verified`);
  console.log(`quality score ${smart.score.toFixed(1)} (first random draw scored ${smart.firstScore.toFixed(1)}, ${smart.changes} improving changes kept)\n`);
  console.log('TRACK CODE:\n' + code);

  const outFile = args.out || process.env.OUTPUT_FILE;
  if (outFile) fs.writeFileSync(outFile, code + '\n');
  if (args.preview) fs.writeFileSync(args.preview, `seed ${args.seed}\n\n${map}\n`);
}

if (require.main === module) main();
module.exports = { smartTrack, randomChoices, build, score, mulberry32, verify, STYLES, DEFAULT_SCORING, S_TURN_ALL, detectShapes, SHAPES, checkpointIdFor, hasSides, startIdFor };
